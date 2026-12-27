import { AsyncLocalStorage } from "node:async_hooks";

const deadline = new AsyncLocalStorage<number>();
export function withinDeadline<T>(end:number, work:()=>Promise<T>) {
  return deadline.run(end,work);
}
export function providerTimeout(ms:number) {
  const left=(deadline.getStore() ?? Infinity)-Date.now();
  if(left<=0) throw new Error("Worker deadline reached");
  return AbortSignal.timeout(Math.min(ms,left));
}
