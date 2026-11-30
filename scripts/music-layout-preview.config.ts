/**
 * Build for the music-workbench layout harness (`scripts/music-layout-preview.tsx`).
 * Same three deviations from the plugin bundle as the studio preview: iife,
 * primitives inlined, plain `.css` imports stubbed. See that config for why.
 */
import { fileURLToPath } from 'node:url'
import configs from '../tsdown.config.ts'

const client = configs[1]

const PLAIN_CSS_PREFIX = '\0music-layout-preview-css-stub:'
const PLAIN_CSS_SUFFIX = '.stub'

export default {
  ...client,
  name: 'music-layout-preview',
  entry: { preview: fileURLToPath(new URL('./music-layout-preview.tsx', import.meta.url)) },
  outDir: fileURLToPath(new URL('../.music-layout-preview', import.meta.url)),
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  sourcemap: false,
  clean: true,
  deps: {
    neverBundle: [],
    alwaysBundle: ['react', 'react-dom', 'lucide-react', '@deepseek-ai/dsh-client-ui-primitives', 'clsx', 'abcjs', 'abcjs/dist/abcjs-basic-min.js'],
  },
  plugins: [
    {
      name: 'music-layout-preview-plain-css-stub',
      enforce: 'pre' as const,
      resolveId(source: string) {
        if (!source.endsWith('.css') || source.endsWith('.module.css')) return null
        return PLAIN_CSS_PREFIX + source + PLAIN_CSS_SUFFIX
      },
      load(id: string) {
        if (!id.startsWith(PLAIN_CSS_PREFIX)) return null
        return 'export default {}\n'
      },
    },
    ...(client.plugins ?? []),
  ],
  // Drops the ModuleLoader registration banner; see studio-preview.config.ts.
  outputOptions: { entryFileNames: 'preview.js', banner: '', footer: '', intro: '' },
}
