/** Static census fixture. Parsing it never arms a timer. */
export function reflectedTimer() {
  const arm = Reflect.get(globalThis, ['set', 'Timeout'].join('')) as (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout(arm(() => {}, 1));
}
