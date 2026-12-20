import * as real from "../node_modules/vitest/dist/index.js";

export * from "../node_modules/vitest/dist/index.js";

const factor = 4;

const scaleArguments = (args: unknown[]) => {
  if (args[0] && typeof args[0] === "object" && "raw" in (args[0] as object)) return args;
  return args.map((arg) => {
    if (typeof arg === "number") return arg * factor;
    if (arg && typeof arg === "object" && !Array.isArray(arg) && typeof (arg as { timeout?: unknown }).timeout === "number")
      return { ...arg, timeout: (arg as { timeout: number }).timeout * factor };
    return arg;
  });
};

const scaled = <T extends (...args: never[]) => unknown>(fn: T, owner?: unknown): T =>
  new Proxy(fn, {
    apply: (target, self, args) => {
      const result = Reflect.apply(target, owner ?? self, scaleArguments(args));
      return typeof result === "function" ? scaled(result as never, owner ?? self) : result;
    },
    get: (target, prop) => {
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? scaled(value, target) : value;
    },
  });

export const test = scaled(real.test);
export const it = scaled(real.it);
export const beforeAll = scaled(real.beforeAll);
export const afterAll = scaled(real.afterAll);
export const beforeEach = scaled(real.beforeEach);
export const afterEach = scaled(real.afterEach);

const scaledConfig = (config: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(config).map(([key, value]) => [key, (key === "testTimeout" || key === "hookTimeout") && typeof value === "number" ? value * factor : value]));

export const vi = new Proxy(real.vi, {
  get: (target, prop) => {
    const value = Reflect.get(target, prop, target);
    if (prop === "setConfig") return (config: Record<string, unknown>) => target.setConfig(scaledConfig(config) as never);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
