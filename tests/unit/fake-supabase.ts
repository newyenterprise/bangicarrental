/**
 * A stand-in for the Supabase service client in unit tests of server code. Every
 * query is recorded (table, operation, payload, filters) and answered by the
 * test's handler, so a test can fail one query and check what the code did next.
 */
export type FakeCall = {
  table: string;
  op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' | 'rpc' | 'getUserById';
  payload?: unknown;
  filters: [string, string, unknown][];
};
export type FakeResult = { data?: unknown; error?: unknown; count?: number };
export type FakeHandler = (call: FakeCall) => FakeResult | Promise<FakeResult>;

export function fakeSupabase(handler: FakeHandler) {
  const calls: FakeCall[] = [];
  const answer = async (call: FakeCall) => {
    calls.push(call);
    const result = await handler(call);
    return { data: result.data ?? null, error: result.error ?? null, count: result.count ?? null };
  };

  const from = (table: string) => {
    const call: FakeCall = { table, op: 'select', filters: [] };
    let write = false;
    const setOp = (op: FakeCall['op'], payload?: unknown) => {
      call.op = op;
      call.payload = payload;
      write = true;
      return builder;
    };
    const filter = (kind: string) => (column: string, value: unknown) => {
      call.filters.push([kind, column, value]);
      return builder;
    };
    const builder = {
      select: () => (write ? builder : setOp('select')),
      insert: (payload: unknown) => setOp('insert', payload),
      update: (payload: unknown) => setOp('update', payload),
      upsert: (payload: unknown) => setOp('upsert', payload),
      delete: () => setOp('delete'),
      eq: filter('eq'),
      neq: filter('neq'),
      in: filter('in'),
      is: filter('is'),
      // not(column, operator, value) is recorded as ['not', column, `${operator}.${value}`], as PostgREST spells it.
      not: (column: string, operator: string, value: unknown) => {
        call.filters.push(['not', column, `${operator}.${value}`]);
        return builder;
      },
      or: filter('or'),
      lt: filter('lt'),
      lte: filter('lte'),
      gt: filter('gt'),
      gte: filter('gte'),
      // Recorded as ['order', column, 'asc' | 'desc'].
      order: (column: string, options?: { ascending?: boolean }) => {
        call.filters.push(['order', column, options?.ascending === false ? 'desc' : 'asc']);
        return builder;
      },
      range: () => builder,
      limit: () => builder,
      single: () => builder,
      maybeSingle: () => builder,
      abortSignal: () => builder,
      then: <T>(resolve: (value: Awaited<ReturnType<typeof answer>>) => T, reject?: (reason: unknown) => T) => answer(call).then(resolve, reject),
    };
    return builder;
  };

  const client = {
    from,
    rpc: (name: string, args: unknown) => answer({ table: name, op: 'rpc', payload: args, filters: [] }),
    auth: { admin: { getUserById: (id: string) => answer({ table: 'auth.users', op: 'getUserById', payload: id, filters: [] }) } },
    storage: { from: () => ({ remove: async () => ({ data: null, error: null }), upload: async () => ({ data: null, error: null }) }) },
  };
  return { client, calls };
}

/** True when the call has this filter (for example ['eq', 'status', 'confirmed']). */
export const hasFilter = (call: FakeCall, kind: string, column: string, value?: unknown) =>
  call.filters.some(([k, c, v]) => k === kind && c === column && (value === undefined || v === value));
