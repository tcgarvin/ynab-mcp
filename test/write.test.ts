import { afterEach, describe, expect, it, vi } from 'vitest';
import { YnabClient } from '../src/ynab/client';
import {
  annotateTransactions,
  assignToCategory,
  categorizeTransactions,
  toMilliunits,
  type AnnotationRequest,
  type CategorizationRequest,
} from '../src/ynab/write';

function stubSave(data: unknown, status = 200) {
  const bodies: unknown[] = [];
  const methods: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: URL, init: RequestInit) => {
      methods.push(init.method ?? '');
      bodies.push(JSON.parse(String(init.body)));
      return Response.json(data, { status });
    }),
  );
  return { bodies, methods };
}

const request: CategorizationRequest = { transactionId: 't1', categoryId: 'food', approved: true };
const saved = { id: 't1', approved: true, category_id: 'food', category_name: 'Food' };

afterEach(() => vi.unstubAllGlobals());

describe('categorizeTransactions', () => {
  it('sends only the id, category, and approval status', async () => {
    const { bodies, methods } = stubSave({ data: { transactions: [saved] } });

    await categorizeTransactions(new YnabClient('token'), 'plan', [request]);

    expect(methods).toEqual(['PATCH']);
    expect(bodies).toEqual([
      { transactions: [{ id: 't1', category_id: 'food', approved: true }] },
    ]);
  });

  it('always sends approved, so an unapproved value is explicit too', async () => {
    const { bodies } = stubSave({ data: { transactions: [{ ...saved, approved: false }] } });

    await categorizeTransactions(new YnabClient('token'), 'plan', [
      { ...request, approved: false },
    ]);

    expect(bodies[0]).toEqual({
      transactions: [{ id: 't1', category_id: 'food', approved: false }],
    });
  });

  it('reports a change as updated when YNAB saved it', async () => {
    stubSave({ data: { transactions: [saved] } });

    const result = await categorizeTransactions(new YnabClient('token'), 'plan', [request]);

    expect(result.updated_count).toBe(1);
    expect(result.not_applied_count).toBe(0);
    expect(result.results[0]).toEqual({
      id: 't1',
      status: 'updated',
      category: 'Food',
      approved: true,
    });
  });

  it('accepts a single-transaction response shape', async () => {
    stubSave({ data: { transaction: saved } });

    const result = await categorizeTransactions(new YnabClient('token'), 'plan', [request]);

    expect(result.updated_count).toBe(1);
  });

  it('reports not_applied when YNAB silently keeps another category', async () => {
    stubSave({
      data: { transactions: [{ ...saved, category_id: 'split-id', category_name: 'Split' }] },
    });

    const result = await categorizeTransactions(new YnabClient('token'), 'plan', [request]);

    expect(result.updated_count).toBe(0);
    expect(result.not_applied_count).toBe(1);
    expect(result.results[0]).toMatchObject({ status: 'not_applied', category: 'Split' });
  });

  it('reports not_applied when YNAB leaves a transaction out of its response', async () => {
    stubSave({ data: { transactions: [saved] } });

    const result = await categorizeTransactions(new YnabClient('token'), 'plan', [
      request,
      { ...request, transactionId: 'missing' },
    ]);

    expect(result.updated_count).toBe(1);
    expect(result.results[1]).toMatchObject({ id: 'missing', status: 'not_applied' });
  });

  it('raises YNAB validation errors', async () => {
    stubSave({ error: { id: '400', name: 'bad_request', detail: 'Bad category' } }, 400);

    await expect(
      categorizeTransactions(new YnabClient('token'), 'plan', [request]),
    ).rejects.toThrow('Bad category');
  });
});

describe('annotateTransactions', () => {
  const annotation: AnnotationRequest = {
    transactionId: 't1',
    approved: false,
    memo: 'needs Tim',
    flagColor: 'red',
  };
  const savedAnnotation = { id: 't1', approved: false, memo: 'needs Tim', flag_color: 'red' };

  it('sends the memo, flag, and approval status, but never a category', async () => {
    const { bodies, methods } = stubSave({ data: { transactions: [savedAnnotation] } });

    await annotateTransactions(new YnabClient('token'), 'plan', [annotation]);

    expect(methods).toEqual(['PATCH']);
    expect(bodies).toEqual([
      { transactions: [{ id: 't1', approved: false, memo: 'needs Tim', flag_color: 'red' }] },
    ]);
  });

  it('leaves out a memo or flag that was not provided, so YNAB keeps it', async () => {
    const { bodies } = stubSave({ data: { transactions: [savedAnnotation] } });

    await annotateTransactions(new YnabClient('token'), 'plan', [
      { transactionId: 't1', approved: false, flagColor: 'red' },
    ]);

    expect(bodies[0]).toEqual({ transactions: [{ id: 't1', approved: false, flag_color: 'red' }] });
  });

  it('sends null to clear a memo and flag', async () => {
    const { bodies } = stubSave({
      data: { transactions: [{ id: 't1', approved: true, memo: null, flag_color: null }] },
    });

    const result = await annotateTransactions(new YnabClient('token'), 'plan', [
      { transactionId: 't1', approved: true, memo: null, flagColor: null },
    ]);

    expect(bodies[0]).toEqual({
      transactions: [{ id: 't1', approved: true, memo: null, flag_color: null }],
    });
    expect(result.updated_count).toBe(1);
  });

  it('treats an empty flag from YNAB as cleared', async () => {
    stubSave({ data: { transactions: [{ id: 't1', approved: true, flag_color: '' }] } });

    const result = await annotateTransactions(new YnabClient('token'), 'plan', [
      { transactionId: 't1', approved: true, flagColor: null },
    ]);

    expect(result.results[0]).toEqual({
      id: 't1',
      status: 'updated',
      memo: null,
      flag_color: null,
      approved: true,
    });
  });

  it('does not report a difference in surrounding whitespace as a failure', async () => {
    stubSave({ data: { transactions: [savedAnnotation] } });

    const result = await annotateTransactions(new YnabClient('token'), 'plan', [
      { ...annotation, memo: '  needs Tim ' },
    ]);

    expect(result.updated_count).toBe(1);
  });

  it('reports not_applied when YNAB saved something else', async () => {
    stubSave({ data: { transactions: [{ ...savedAnnotation, flag_color: 'blue' }] } });

    const result = await annotateTransactions(new YnabClient('token'), 'plan', [annotation]);

    expect(result.not_applied_count).toBe(1);
    expect(result.results[0]).toMatchObject({ status: 'not_applied', flag_color: 'blue' });
  });

  it('reports not_applied when YNAB leaves a transaction out of its response', async () => {
    stubSave({ data: { transactions: [] } });

    const result = await annotateTransactions(new YnabClient('token'), 'plan', [annotation]);

    expect(result.results[0]).toMatchObject({ id: 't1', status: 'not_applied' });
  });
});

describe('toMilliunits', () => {
  it('converts decimal currency to thousandths', () => {
    expect(toMilliunits(600)).toBe(600000);
    expect(toMilliunits(781.22)).toBe(781220);
    expect(toMilliunits(-0.005)).toBe(-5);
  });

  it('refuses amounts finer than a thousandth', () => {
    expect(() => toMilliunits(1.0005)).toThrow('three decimal places');
  });

  it('refuses amounts out of range', () => {
    expect(() => toMilliunits(Number.NaN)).toThrow('out of range');
    expect(() => toMilliunits(2e9)).toThrow('out of range');
  });
});

describe('assignToCategory', () => {
  const category = {
    id: 'xmas',
    name: 'Christmas',
    category_group_name: 'Holidays',
    deleted: false,
    internal: false,
    budgeted: 200000,
    activity: -50000,
    balance: 150000,
  };

  /** Answers the read with `category`, and the save with what was sent unless `saved` is given. */
  function stubCategory(overrides: Record<string, unknown> = {}, saved?: Record<string, unknown>) {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const current = { ...category, ...overrides };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL, init: RequestInit) => {
        const method = init.method ?? 'GET';
        const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
        calls.push({ method, url: String(url), body });
        if (method === 'GET') return Response.json({ data: { category: current } });
        const budgeted = (body as { category: { budgeted: number } }).category.budgeted;
        const balance = current.balance + budgeted - current.budgeted;
        return Response.json({ data: { category: { ...current, budgeted, balance, ...saved } } });
      }),
    );
    return calls;
  }

  it('adds to the current amount, reading it first', async () => {
    const calls = stubCategory();

    const result = await assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      add: 600,
    });

    expect(calls.map((call) => call.method)).toEqual(['GET', 'PATCH']);
    expect(calls[1]?.url).toBe(
      'https://api.ynab.com/v1/plans/plan/months/2026-12-01/categories/xmas',
    );
    expect(calls[1]?.body).toEqual({ category: { budgeted: 800000 } });
    expect(result).toEqual({
      status: 'updated',
      month: '2026-12-01',
      category_id: 'xmas',
      category: 'Christmas',
      group: 'Holidays',
      previous_assigned: 200,
      assigned: 800,
      change: 600,
      available: 750,
    });
  });

  it('sets the total, and reports the previous amount so it can be undone', async () => {
    const calls = stubCategory();

    const result = await assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      assigned: 125.5,
    });

    expect(calls[1]?.body).toEqual({ category: { budgeted: 125500 } });
    expect(result).toMatchObject({ status: 'updated', previous_assigned: 200, change: -74.5 });
  });

  it('takes money out with a negative add', async () => {
    const calls = stubCategory();

    await assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      add: -50,
    });

    expect(calls[1]?.body).toEqual({ category: { budgeted: 150000 } });
  });

  it('reports not_applied when YNAB saves a different amount', async () => {
    stubCategory({}, { budgeted: 200000 });

    const result = await assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      add: 600,
    });

    expect(result).toMatchObject({ status: 'not_applied', assigned: 200, change: 0 });
  });

  it('says a failed save may have applied, and gives the total to retry with', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        methods.push(init.method ?? 'GET');
        if (init.method === 'PATCH') return new Response('not json', { status: 200 });
        return Response.json({ data: { category } });
      }),
    );

    const failure = assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      add: 600,
    });

    await expect(failure).rejects.toThrow('may have applied');
    await expect(failure).rejects.toThrow('was 200 before');
    await expect(failure).rejects.toThrow('pass assigned: 800, not add');
    expect(methods).toEqual(['GET', 'PATCH']);
  });

  it('says the same when the save returns an unexpected shape', async () => {
    stubCategory({}, { budgeted: 'oops' });

    await expect(
      assignToCategory(new YnabClient('token'), 'plan', {
        month: '2026-12-01',
        categoryId: 'xmas',
        add: 600,
      }),
    ).rejects.toThrow('pass assigned: 800, not add');
  });

  it('does not say a failed read may have applied', async () => {
    const error = { error: { id: '500', name: 'internal', detail: 'Server trouble' } };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(error, { status: 500 })));

    const failure = assignToCategory(new YnabClient('token'), 'plan', {
      month: '2026-12-01',
      categoryId: 'xmas',
      add: 600,
    });

    await expect(failure).rejects.toThrow('Server trouble');
    await expect(failure).rejects.not.toThrow('may have applied');
  });

  it('refuses a deleted category without saving', async () => {
    const calls = stubCategory({ deleted: true });

    await expect(
      assignToCategory(new YnabClient('token'), 'plan', {
        month: '2026-12-01',
        categoryId: 'xmas',
        add: 600,
      }),
    ).rejects.toThrow('deleted');
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it('refuses internal categories such as Ready to Assign without saving', async () => {
    const calls = stubCategory({ internal: true, name: 'Inflow: Ready to Assign' });

    await expect(
      assignToCategory(new YnabClient('token'), 'plan', {
        month: '2026-12-01',
        categoryId: 'xmas',
        assigned: 10,
      }),
    ).rejects.toThrow("can't be assigned");
    expect(calls.map((call) => call.method)).toEqual(['GET']);
  });

  it('raises YNAB errors from the read without saving', async () => {
    const error = { error: { id: '404', name: 'not_found', detail: 'Category not found' } };
    const stub = vi.fn(async () => Response.json(error, { status: 404 }));
    vi.stubGlobal('fetch', stub);

    await expect(
      assignToCategory(new YnabClient('token'), 'plan', {
        month: '2026-12-01',
        categoryId: 'missing',
        add: 1,
      }),
    ).rejects.toThrow('Category not found');
    expect(stub).toHaveBeenCalledTimes(1);
  });
});
