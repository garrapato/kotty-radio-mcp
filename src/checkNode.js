// @ts-check
// Imported first by index.js: ES modules evaluate in import order, so this
// runs before undici (which needs Node >= 22.19) is evaluated.

export const MIN_NODE = '22.19.0';

/**
 * @param {string} version  e.g. process.versions.node
 * @param {string} [min]
 */
export function isSupportedNode(version, min = MIN_NODE) {
  const a = version.replace(/^v/, '').split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}

if (!isSupportedNode(process.versions.node)) {
  console.error(
    `kotty-radio-mcp requires Node.js >= ${MIN_NODE} (current: ${process.versions.node})`,
  );
  process.exit(1);
}
