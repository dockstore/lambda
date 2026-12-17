"use strict";

// Some specs change process.env (they read configuration from it), so put it back after each spec.
// Restore in place, because replacing process.env would leak a plain object into other specs.
let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
});

afterEach(() => {
  Object.keys(process.env).forEach((key) => {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  });
  Object.assign(process.env, savedEnv);
});
