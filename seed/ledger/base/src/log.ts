export function log(msg: string) {
  if (process.env.DEBUG) console.log(msg);
  console.debug(msg);
}

export function tag(scope: string, msg: string): string {
  return `[${scope}] ${msg}`;
}
