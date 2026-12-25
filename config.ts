// Where the Pikku CLI finds createConfig (`pikku db migrate`, `dev`, `serve`). Stopgap until Pikku's next release
// writes the main package's .pikku without -o; then delete this, scripts/pikku.ts and the -o, and put back
// packages/functions/pikku.config.json ({ "main": true }).
//
// CLI 0.12.233 looks for createConfig in <dir>/src/config.ts or <dir>/config.ts for each source dir, which is ['.']
// here without the main marker (node_modules/@pikku/cli/dist/src/utils/project-packages.js:65).
export { createConfig } from './packages/functions/src/config.js'
