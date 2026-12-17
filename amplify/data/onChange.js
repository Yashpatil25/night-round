// onChange subscription resolver (NONE data source). It runs once when a client subscribes;
// AppSync then pushes each mutation's result. /desk and /van ignore results with ok = false.
export function request() {
  return {};
}

export function response() {
  return null;
}
