# Vendored three.js

- `three.min.js`: three.js **0.188.0** plus RoundedBoxGeometry, mergeGeometries and RoomEnvironment, bundled as one classic script that sets `window.THREE`. A classic script is used because ES modules do not load from `file://`.
- Licence: MIT, see `THREE-LICENSE.txt`. Ship that file with every deck (the build script does it).
- SHA-256: `25a4713bf09110edbf1d9683b109045a41109dd52ab3bfe99e45e930cc3f7b9c`

You do not need npm to make a deck. Only to upgrade the library, in an empty folder:

```bash
npm init -y && npm install three@0.188.0 esbuild@0.28.2
cp <this folder>/three-entry.js .
npx esbuild three-entry.js --bundle --minify --format=iife --target=es2020 --charset=utf8 --legal-comments=inline --outfile=three.min.js
```

After an upgrade, rebuild the example and run `verify-3d`; releases can rename or remove rendering options.
