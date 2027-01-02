/**
 * Lets started work finish: effects, stubbed answers and the renders that
 * follow. It counts turns of the event loop, because one longer timer can
 * fire before them all when the machine stalls.
 */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn++) await new Promise((resolve) => setTimeout(resolve, 1));
}
