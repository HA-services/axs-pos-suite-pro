/** @odoo-module */
// Code 128 (set B) barcode as an inline SVG string, drawn in the browser so receipts print offline.

const PATTERNS = [
    "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
    "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
    "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
    "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
    "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
    "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
    "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
    "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
    "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
    "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
    "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B = 104;
const STOP = 106;

/** Module widths of the bars and spaces of ``text`` (printable ASCII only). */
export function code128Widths(text) {
    const codes = [START_B];
    for (const char of String(text)) {
        const code = char.charCodeAt(0) - 32;
        if (code < 0 || code > 94) {
            throw new Error(`Character not supported in a Code 128 barcode: ${char}`);
        }
        codes.push(code);
    }
    let checksum = START_B;
    codes.slice(1).forEach((code, index) => (checksum += code * (index + 1)));
    codes.push(checksum % 103, STOP);
    return codes.map((code) => PATTERNS[code]).join("");
}

/** SVG markup of the barcode; ``height`` and ``module`` (bar unit) in pixels. */
export function code128Svg(text, { height = 48, module = 1.6, quiet = 10 } = {}) {
    const widths = code128Widths(text);
    let x = quiet;
    let bars = "";
    [...widths].forEach((w, index) => {
        const width = Number(w) * module;
        if (index % 2 === 0) {
            bars += `<rect x="${x.toFixed(2)}" y="0" width="${width.toFixed(2)}" height="${height}"/>`;
        }
        x += width;
    });
    const total = (x + quiet).toFixed(2);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" viewBox="0 0 ${total} ${height}" fill="#000">${bars}</svg>`;
}

/** Data URI of the barcode, usable in an <img> tag. */
export function code128DataUri(text, options) {
    return "data:image/svg+xml;base64," + btoa(code128Svg(text, options));
}
