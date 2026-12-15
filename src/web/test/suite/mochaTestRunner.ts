// Imports mocha for the browser, defining the `mocha` global.
import "mocha/mocha";

mocha.setup({ ui: "tdd", reporter: undefined });

export const run = (): Promise<void> =>
  new Promise((c, e) => {
    mocha.run((failures) => {
      if (failures > 0) e(new Error(`${failures} tests failed.`));
      else c();
    });
  });
