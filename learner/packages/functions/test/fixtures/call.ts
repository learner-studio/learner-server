/** A Pikku function's body called directly, typed by its declared output (Pikku types a body `Promise<void> | Promise<Out>`). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const call = <F extends { func: (...args: any[]) => Promise<unknown> }>(fn: F, ...args: Parameters<F['func']>) =>
  fn.func(...args) as Promise<Exclude<Awaited<ReturnType<F['func']>>, void>>
