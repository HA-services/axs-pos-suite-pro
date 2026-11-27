"""Code 128 (set B) barcodes as SVG, without image libraries (mirror of static/src/code128.js)."""
import base64

PATTERNS = [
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
]
START_B = 104
STOP = 106


def code128_widths(text):
    codes = [START_B]
    for char in str(text):
        code = ord(char) - 32
        if not 0 <= code <= 94:
            raise ValueError("Character not supported in a Code 128 barcode: %r" % char)
        codes.append(code)
    checksum = START_B + sum(code * index for index, code in enumerate(codes[1:], start=1))
    codes += [checksum % 103, STOP]
    return ''.join(PATTERNS[code] for code in codes)


def code128_svg(text, height=48, module=1.6, quiet=10):
    x = quiet
    bars = []
    for index, width in enumerate(code128_widths(text)):
        width = int(width) * module
        if index % 2 == 0:
            bars.append('<rect x="%.2f" y="0" width="%.2f" height="%s"/>' % (x, width, height))
        x += width
    total = '%.2f' % (x + quiet)
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="%s" height="%s" viewBox="0 0 %s %s" fill="#000">%s</svg>'
            % (total, height, total, height, ''.join(bars)))


def code128_data_uri(text):
    return 'data:image/svg+xml;base64,' + base64.b64encode(code128_svg(text).encode()).decode()
