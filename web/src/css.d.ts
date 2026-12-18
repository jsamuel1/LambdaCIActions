// TS7 (tsgo) reports TS2882 for side-effect imports with no module declaration
// (TS 5.x silently allowed `import './styles.css'` under moduleResolution: Bundler).
// esbuild handles the actual CSS bundling; this just gives tsc a declaration.
declare module '*.css';
