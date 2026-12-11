// OpenCode (Rune) ./gui-experimental CommonJS bundle
// Replaces OpenCode's fallback `<img data-component="custom-managed-provider-icon">`
// next to "Antigravity" providers with the official Antigravity SVG logo.

const { Plugin } = require("@opencode/plugin/gui");

const ANTIGRAVITY_SVG = `<svg width="40" height="40" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg">
<mask id="mask0_agy" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="4" y="4" width="32" height="32">
<path d="M33.0017 34.7292C34.7884 36.1587 37.4682 35.2056 35.0115 32.5854C27.6419 24.9626 29.2053 4 20.049 4C10.8927 4 12.456 24.9626 5.08629 32.5854C2.40641 35.4438 5.3096 36.1587 7.09621 34.7292C14.0192 29.7269 13.5726 20.913 20.049 20.913C26.5253 20.913 26.0787 29.7269 33.0017 34.7292Z" fill="black"/>
</mask>
<g mask="url(#mask0_agy)">
<g filter="url(#f0)"><path d="M2.6428 -3.09688C2.0994 2.00961 6.22486 6.70203 11.8573 7.38397C17.4897 8.06591 22.4962 4.47909 23.0395 -0.627401C23.5829 -5.73389 19.4575 -10.4263 13.8251 -11.1082C8.19268 -11.7902 3.1862 -8.20337 2.6428 -3.09688Z" fill="#FFE432"/></g>
<g filter="url(#f1)"><path d="M24.359 13.5949C25.7702 20.0758 31.9478 24.0825 38.1572 22.5441C44.3666 21.0058 48.2563 14.5049 46.8451 8.0241C45.4339 1.54324 39.2563 -2.46345 33.0469 -0.925119C26.8375 0.613209 22.9479 7.11405 24.359 13.5949Z" fill="#FC413D"/></g>
<g filter="url(#f2)"><path d="M-12.5892 17.9443C-10.8061 24.6327 -2.77556 28.0574 5.34752 25.5933C13.4706 23.1294 18.6101 15.7099 16.827 9.02145C15.0439 2.33301 7.0133 -1.09159 -1.10977 1.3724C-9.23284 3.83637 -14.3724 11.2559 -12.5892 17.9443Z" fill="#00B95C"/></g>
<g filter="url(#f3)"><path d="M-6.1442 23.4854C-1.67415 28.3554 6.02429 28.048 11.0507 22.7989C16.0772 17.5497 16.5282 9.34639 12.0581 4.47628C7.58808 -0.39381 -0.110356 -0.0864739 -5.13679 5.16274C-10.1632 10.412 -10.6143 18.6153 -6.1442 23.4854Z" fill="#00B95C"/></g>
<g filter="url(#f4)"><path d="M17.2432 41.8532C18.6312 48.2281 24.4218 52.24 30.1768 50.8142C35.9317 49.3883 39.4718 43.0649 38.0837 36.6901C36.6958 30.3153 30.9053 26.3034 25.1501 27.7291C19.3952 29.155 15.8551 35.4784 17.2432 41.8532Z" fill="#3186FF"/></g>
<g filter="url(#f5)"><path d="M7.43056 -9.06427C4.52402 -2.15801 7.70398 6.09157 14.5332 9.36164C21.3624 12.6317 29.2548 9.68399 32.1612 2.77772C35.0679 -4.12855 31.8879 -12.3781 25.0588 -15.6482C18.2295 -18.9183 10.3371 -15.9705 7.43056 -9.06427Z" fill="#FBBC04"/></g>
<g filter="url(#f6)"><path d="M-0.355758 57.5976C-7.3922 54.6515 4.6329 30.4094 7.6231 22.2847C10.6134 14.1599 18.7416 9.96211 25.778 12.9086C32.8145 15.855 41.1549 32.0836 38.1644 40.2085C35.1742 48.3331 6.6807 60.544 -0.355758 57.5976Z" fill="#3186FF"/></g>
</g>
<defs>
<filter id="f0" x="0" y="-14" width="26" height="24" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="1.3"/></filter>
<filter id="f1" x="11" y="-14" width="48" height="49" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="6.2"/></filter>
<filter id="f2" x="-24" y="-10" width="52" height="47" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="5.3"/></filter>
<filter id="f3" x="-20" y="-10" width="46" height="48" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="5.3"/></filter>
<filter id="f4" x="6" y="17" width="42" height="44" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="5.0"/></filter>
<filter id="f5" x="-3" y="-26" width="46" height="46" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="4.5"/></filter>
<filter id="f6" x="-11" y="3" width="58" height="63" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="4.1"/></filter>
</defs>
</svg>`;

const ANTIGRAVITY_DATA_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(ANTIGRAVITY_SVG)}`;

function looksLikeAntigravityContext(el) {
  let node = el.parentElement;
  for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
    const text = (node.textContent || "").toLowerCase();
    if (text.includes("antigravity")) return true;
  }
  return false;
}

function patchProviderIcons() {
  if (typeof document === "undefined") return;
  const imgs = document.querySelectorAll('img[data-component="custom-managed-provider-icon"]');
  for (const img of imgs) {
    if (img.getAttribute("data-antigravity-icon") === "1") continue;
    if (!looksLikeAntigravityContext(img)) continue;
    img.setAttribute("src", ANTIGRAVITY_DATA_URI);
    img.setAttribute("data-antigravity-icon", "1");
  }
}

module.exports = {
  default: Plugin.define({
    setup() {
      patchProviderIcons();
      if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
      const observer = new MutationObserver(() => patchProviderIcons());
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
      });
      return () => observer.disconnect();
    },
  }),
};
