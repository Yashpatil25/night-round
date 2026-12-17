// onChange subscription resolver (NONE data source): pass every mutation result through.
// /desk and /van ignore results with ok = false.
export function request() {
  return {};
}

export function response(ctx) {
  return ctx.result;
}
