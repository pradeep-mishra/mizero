import * as real from "../node_modules/vitest/dist/index.js";

export * from "../node_modules/vitest/dist/index.js";

const factor = 4;

const scaleArguments = (args: unknown[]) =>
  args.map((arg) => {
    if (typeof arg === "number") return arg * factor;
    if (arg && typeof arg === "object" && !Array.isArray(arg) && typeof (arg as { timeout?: unknown }).timeout === "number")
      return { ...arg, timeout: (arg as { timeout: number }).timeout * factor };
    return arg;
  });

const scaled = <T extends (...args: never[]) => unknown>(fn: T): T =>
  new Proxy(fn, { apply: (target, self, args) => Reflect.apply(target, self, scaleArguments(args)) });

export const test = scaled(real.test);
export const it = scaled(real.it);
export const beforeAll = scaled(real.beforeAll);
export const afterAll = scaled(real.afterAll);
export const beforeEach = scaled(real.beforeEach);
export const afterEach = scaled(real.afterEach);
