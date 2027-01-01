// Everything that differs between operating systems sits behind this one object. See docs/platform.md.
export const platform = (await ({ win32: () => import('./win.mjs'), darwin: () => import('./mac.mjs'), linux: () => import('./linux.mjs') }[process.platform] ?? (() => { throw new Error(`KnockPC does not run on ${process.platform} yet`); }))()).default;
