import { z } from 'zod';
import type { YnabClient } from './client';
import { fromMilliunits } from './read';

export interface CategorizationRequest {
  transactionId: string;
  categoryId: string;
  approved: boolean;
}

const savedTransactionSchema = z.object({
  id: z.string(),
  approved: z.boolean(),
  category_id: z.string().nullish(),
  category_name: z.string().nullish(),
  memo: z.string().nullish(),
  flag_color: z.string().nullish(),
});
type SavedTransaction = z.output<typeof savedTransactionSchema>;

const saveResponseSchema = z.object({
  data: z.object({
    // YNAB documents `transactions` for multi-item saves, so a single-item save may use `transaction`.
    transaction: savedTransactionSchema.nullish(),
    transactions: z.array(savedTransactionSchema).nullish(),
  }),
});

/**
 * Applies category changes to existing transactions and reports what YNAB actually saved.
 *
 * A successful response doesn't prove a change applied: YNAB ignores category changes on split
 * transactions and Credit Card Payment categories, so each result is compared with the request.
 * `approved` is always sent because YNAB documents an omitted value as unapproved, which could
 * otherwise un-approve transactions the user already reviewed.
 */
export async function categorizeTransactions(
  client: YnabClient,
  planId: string,
  requests: CategorizationRequest[],
) {
  const saved = await saveTransactions(
    client,
    planId,
    requests.map((request) => ({
      id: request.transactionId,
      category_id: request.categoryId,
      approved: request.approved,
    })),
  );
  return summarize(requests.map((request) => toResult(request, saved.get(request.transactionId))));
}

export const FLAG_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const;
export type FlagColor = (typeof FLAG_COLORS)[number];

export interface AnnotationRequest {
  transactionId: string;
  approved: boolean;
  /** Replaces the memo. Null clears it, and leaving it out keeps it. */
  memo?: string | null | undefined;
  /** Replaces the flag. Null clears it, and leaving it out keeps it. */
  flagColor?: FlagColor | null | undefined;
}

/**
 * Sets memos and flags on existing transactions and reports what YNAB actually saved. `approved` is
 * always sent, for the same reason as in categorizeTransactions.
 */
export async function annotateTransactions(
  client: YnabClient,
  planId: string,
  requests: AnnotationRequest[],
) {
  const saved = await saveTransactions(
    client,
    planId,
    requests.map((request) => ({
      id: request.transactionId,
      approved: request.approved,
      ...(request.memo === undefined ? {} : { memo: request.memo }),
      ...(request.flagColor === undefined ? {} : { flag_color: request.flagColor }),
    })),
  );
  return summarize(
    requests.map((request) => toAnnotationResult(request, saved.get(request.transactionId))),
  );
}

async function saveTransactions(
  client: YnabClient,
  planId: string,
  transactions: Record<string, unknown>[],
): Promise<Map<string, SavedTransaction>> {
  const { data } = await client.patch(
    `/plans/${encodeURIComponent(planId)}/transactions`,
    { transactions },
    saveResponseSchema,
  );
  const saved = new Map<string, SavedTransaction>();
  for (const transaction of [...(data.transactions ?? []), ...(data.transaction ? [data.transaction] : [])]) {
    saved.set(transaction.id, transaction);
  }
  return saved;
}

function summarize<Result extends { status: 'updated' | 'not_applied' }>(results: Result[]) {
  return {
    updated_count: results.filter((result) => result.status === 'updated').length,
    not_applied_count: results.filter((result) => result.status === 'not_applied').length,
    results,
  };
}

function notSaved(id: string) {
  return {
    id,
    status: 'not_applied' as const,
    reason: 'YNAB did not return this transaction as saved. Check the id.',
  };
}

function toAnnotationResult(request: AnnotationRequest, saved: SavedTransaction | undefined) {
  const id = request.transactionId;
  if (saved === undefined) return notSaved(id);

  // YNAB reports "no value" as null or an empty string, and may trim memo whitespace.
  const savedMemo = saved.memo?.trim() || null;
  const savedFlag = saved.flag_color || null;
  const memoApplied = request.memo === undefined || (request.memo?.trim() || null) === savedMemo;
  const flagApplied = request.flagColor === undefined || request.flagColor === savedFlag;
  const current = { memo: savedMemo, flag_color: savedFlag, approved: saved.approved };
  if (!memoApplied || !flagApplied) {
    return {
      id,
      status: 'not_applied' as const,
      reason: 'YNAB saved a different memo or flag than requested.',
      ...current,
    };
  }
  return { id, status: 'updated' as const, ...current };
}

function toResult(request: CategorizationRequest, saved: SavedTransaction | undefined) {
  const id = request.transactionId;
  if (saved === undefined) return notSaved(id);
  if (saved.category_id !== request.categoryId) {
    return {
      id,
      status: 'not_applied' as const,
      reason:
        'YNAB kept a different category. Split transactions and Credit Card Payment categories ' +
        'cannot be set this way.',
      category: saved.category_name ?? null,
      approved: saved.approved,
    };
  }
  return {
    id,
    status: 'updated' as const,
    category: saved.category_name ?? null,
    approved: saved.approved,
  };
}

const monthCategorySchema = z.object({
  data: z.object({
    category: z.object({
      id: z.string(),
      name: z.string(),
      category_group_name: z.string().nullish(),
      deleted: z.boolean(),
      internal: z.boolean().nullish(),
      budgeted: z.number(),
      balance: z.number(),
    }),
  }),
});

/** Exactly one of `assigned` (the new total) or `add` (a change, negative to remove) is set. */
export type AssignmentRequest = {
  month: string;
  categoryId: string;
} & ({ assigned: number; add?: undefined } | { add: number; assigned?: undefined });

/** Larger than any real budget, and small enough that three decimal places stay exact. */
export const MAX_ASSIGN_AMOUNT = 1_000_000_000;

/** Converts a decimal amount to YNAB's integer thousandths, refusing anything finer than that. */
export function toMilliunits(amount: number): number {
  // toFixed rounds to the nearest thousandth, so it only round-trips amounts that already are one.
  if (!(Math.abs(amount) <= MAX_ASSIGN_AMOUNT) || Number(amount.toFixed(3)) !== amount) {
    throw new Error(`${amount} has more than three decimal places or is out of range.`);
  }
  return Math.round(amount * 1000);
}

/**
 * Sets how much is assigned to one category in one month, and reports the amounts before and after.
 *
 * The category is read first, in both modes: "add" needs the current amount, and reporting the
 * previous amount lets the change be undone. That makes two YNAB requests per call. The saved
 * amount is compared with the target, because a successful response doesn't prove a change applied.
 */
export async function assignToCategory(
  client: YnabClient,
  planId: string,
  request: AssignmentRequest,
) {
  const path =
    `/plans/${encodeURIComponent(planId)}/months/${encodeURIComponent(request.month)}` +
    `/categories/${encodeURIComponent(request.categoryId)}`;

  const before = (await client.get(path, monthCategorySchema)).data.category;
  if (before.deleted) throw new Error(`The category "${before.name}" has been deleted.`);
  // Ready to Assign and Uncategorized; get_month leaves these out too.
  if (before.internal) throw new Error(`Money can't be assigned to "${before.name}".`);

  const target =
    request.assigned !== undefined
      ? toMilliunits(request.assigned)
      : before.budgeted + toMilliunits(request.add);
  if (!Number.isSafeInteger(target)) throw new Error('The new assigned amount is out of range.');

  let after: z.output<typeof monthCategorySchema>['data']['category'];
  try {
    after = (await client.patch(path, { category: { budgeted: target } }, monthCategorySchema)).data
      .category;
  } catch (error) {
    // Once the save is sent, YNAB may have applied it even though the reply failed or didn't parse.
    // Retrying an "add" would then add twice, so point the retry at the total instead.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The save to "${before.name}" may have applied even though it failed (${detail}). It ` +
        `was ${fromMilliunits(before.budgeted)} before. Check it with get_month before doing ` +
        `anything else, and to retry, pass assigned: ${fromMilliunits(target)}, not add.`,
    );
  }

  const result = {
    month: request.month,
    category_id: after.id,
    category: after.name,
    group: after.category_group_name ?? null,
    previous_assigned: fromMilliunits(before.budgeted),
    assigned: fromMilliunits(after.budgeted),
    change: fromMilliunits(after.budgeted - before.budgeted),
    available: fromMilliunits(after.balance),
  };
  if (after.budgeted !== target) {
    return {
      status: 'not_applied' as const,
      reason: `YNAB saved ${fromMilliunits(after.budgeted)} instead of ${fromMilliunits(target)}.`,
      ...result,
    };
  }
  return { status: 'updated' as const, ...result };
}
