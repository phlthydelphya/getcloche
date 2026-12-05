'use strict';
// Phase 1b (background blur) runs by default. SMOKE_BLUR=0 is the only value that skips it,
// and the skip prints a line, so a run without the stage can't be read as a full pass.
// Any other value, a typo included, runs the stage.
function blurStage(env) {
  return env.SMOKE_BLUR === '0' ? { run: false, line: 'SKIP: phase 1b (SMOKE_BLUR=0)' } : { run: true };
}

module.exports = { blurStage };
