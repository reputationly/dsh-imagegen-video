// The minified basic build is the same module with the synth/editor halves
// stripped; the package only types its root entry, so this alias points the
// subpath at those same types (see music-score.tsx for why the subpath).
declare module 'abcjs/dist/abcjs-basic-min.js' {
  import abcjs = require('abcjs')
  export = abcjs
}
