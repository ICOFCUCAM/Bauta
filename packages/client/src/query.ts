import { StopalavaError } from './types.js';
import type { Http } from './http.js';
import { toError } from './http.js';

// ---------------------------------------------------------------------------- query builder

type FilterOp =
  'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike' | 'is' | 'in' | 'cs' | 'cd' | 'fts' | 'wfts';

/** Quote a value for use inside in.(...) / or=(...) lists. */
function listValue(v: unknown): string {
  const s = String(v);
  return /[,()"\\\s]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
}

function opValue(op: FilterOp, value: unknown): string {
  if (op === 'in') return `in.(${(value as unknown[]).map(listValue).join(',')})`;
  if ((op === 'cs' || op === 'cd') && Array.isArray(value)) return `${op}.{${value.map(listValue).join(',')}}`;
  if ((op === 'cs' || op === 'cd') && typeof value === 'object') return `${op}.${JSON.stringify(value)}`;
  return `${op}.${value === null ? 'null' : String(value)}`;
}

export interface QueryResult<T> {
  data: T | null;
  error: StopalavaError | null;
  /** Total rows matching the filters when `count: 'exact'` was requested. */
  count: number | null;
  status: number;
}

type Mode = 'select' | 'insert' | 'upsert' | 'update' | 'delete';

/**
 * Chainable, awaitable query: `await client.from('todos').select('id,title').eq('done', false)`.
 */
export class QueryBuilder<Row extends object, Result = Row[]> implements PromiseLike<QueryResult<Result>> {
  private params = new URLSearchParams();
  private mode: Mode = 'select';
  private body: unknown;
  private prefer: string[] = [];
  private returning = false;
  private singleMode: 'single' | 'maybe' | null = null;

  constructor(
    private http: Http,
    private table: string,
  ) {}

  select(columns = '*', options: { count?: 'exact' } = {}): this {
    if (this.mode === 'select') this.params.set('select', columns);
    else {
      this.returning = true;
      if (columns !== '*') this.params.set('select', columns);
    }
    if (options.count) this.prefer.push(`count=${options.count}`);
    return this;
  }

  insert(values: Partial<Row> | Partial<Row>[]): this {
    this.mode = 'insert';
    this.body = values;
    return this;
  }

  upsert(
    values: Partial<Row> | Partial<Row>[],
    options: { onConflict?: string; ignoreDuplicates?: boolean } = {},
  ): this {
    this.mode = 'upsert';
    this.body = values;
    if (options.onConflict) this.params.set('on_conflict', options.onConflict);
    this.prefer.push(`resolution=${options.ignoreDuplicates ? 'ignore' : 'merge'}-duplicates`);
    return this;
  }

  update(values: Partial<Row>): this {
    this.mode = 'update';
    this.body = values;
    return this;
  }

  delete(): this {
    this.mode = 'delete';
    return this;
  }

  // Filters ------------------------------------------------------------------

  filter(column: keyof Row & string, op: FilterOp, value: unknown): this {
    this.params.append(column, opValue(op, value));
    return this;
  }
  eq(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'eq', value);
  }
  neq(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'neq', value);
  }
  gt(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'gt', value);
  }
  gte(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'gte', value);
  }
  lt(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'lt', value);
  }
  lte(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'lte', value);
  }
  /** SQL LIKE; `%` or `*` are wildcards. */
  like(column: keyof Row & string, pattern: string) {
    return this.filter(column, 'like', pattern.replace(/%/g, '*'));
  }
  ilike(column: keyof Row & string, pattern: string) {
    return this.filter(column, 'ilike', pattern.replace(/%/g, '*'));
  }
  is(column: keyof Row & string, value: null | boolean) {
    return this.filter(column, 'is', value);
  }
  in(column: keyof Row & string, values: unknown[]) {
    return this.filter(column, 'in', values);
  }
  contains(column: keyof Row & string, value: unknown[] | Record<string, unknown>) {
    return this.filter(column, 'cs', value);
  }
  containedBy(column: keyof Row & string, value: unknown[] | Record<string, unknown>) {
    return this.filter(column, 'cd', value);
  }
  textSearch(column: keyof Row & string, query: string, options: { type?: 'plain' | 'websearch' } = {}) {
    return this.filter(column, options.type === 'websearch' ? 'wfts' : 'fts', query);
  }
  not(column: keyof Row & string, op: FilterOp, value: unknown): this {
    this.params.append(column, `not.${opValue(op, value)}`);
    return this;
  }
  /** Raw OR expression, e.g. `.or('status.eq.active,priority.gt.3')`. */
  or(expression: string): this {
    this.params.append('or', `(${expression})`);
    return this;
  }

  // Modifiers ----------------------------------------------------------------

  order(column: keyof Row & string, options: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    const part = [column, options.ascending === false ? 'desc' : 'asc'];
    if (options.nullsFirst !== undefined) part.push(options.nullsFirst ? 'nullsfirst' : 'nullslast');
    const existing = this.params.get('order');
    this.params.set('order', existing ? `${existing},${part.join('.')}` : part.join('.'));
    return this;
  }
  limit(n: number): this {
    this.params.set('limit', String(n));
    return this;
  }
  /** Inclusive row range, e.g. `.range(0, 9)` for the first ten rows. */
  range(from: number, to: number): this {
    this.params.set('offset', String(from));
    this.params.set('limit', String(to - from + 1));
    return this;
  }
  /** Return exactly one row as an object; errors if zero or several match. */
  single(): QueryBuilder<Row, Row> {
    this.singleMode = 'single';
    return this as unknown as QueryBuilder<Row, Row>;
  }
  /** Return one row as an object, or null if none match. */
  maybeSingle(): QueryBuilder<Row, Row | null> {
    this.singleMode = 'maybe';
    return this as unknown as QueryBuilder<Row, Row | null>;
  }

  // Execution ----------------------------------------------------------------

  then<A = QueryResult<Result>, B = never>(
    onfulfilled?: ((value: QueryResult<Result>) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private async execute(): Promise<QueryResult<Result>> {
    const method = { select: 'GET', insert: 'POST', upsert: 'POST', update: 'PATCH', delete: 'DELETE' }[this.mode];
    const prefer = [...this.prefer];
    if (this.mode !== 'select') prefer.push(`return=${this.returning ? 'representation' : 'minimal'}`);
    const headers: Record<string, string> = {};
    if (prefer.length) headers.prefer = prefer.join(',');
    const res = await this.http.raw(method, `/rest/v1/${encodeURIComponent(this.table)}`, {
      query: this.params,
      body: this.body,
      headers,
    });
    if (res instanceof StopalavaError) return { data: null, error: res, count: null, status: 0 };
    if (!res.ok) return { data: null, error: await toError(res), count: null, status: res.status };

    const range = res.headers.get('content-range');
    const total = range?.split('/')[1];
    const count = total && total !== '*' ? Number(total) : null;
    const text = await res.text();
    let data: unknown = text ? JSON.parse(text) : null;

    if (this.singleMode && Array.isArray(data)) {
      if (data.length > 1 || (data.length === 0 && this.singleMode === 'single')) {
        const err = new StopalavaError(`Expected one row, got ${data.length}`, 406, 'not_single');
        return { data: null, error: err, count, status: 406 };
      }
      data = data[0] ?? null;
    }
    return { data: data as Result, error: null, count, status: res.status };
  }
}
