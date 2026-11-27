{
    'name': 'POS Suite Pro | Reorder, Returns, Coupons, Discounts, Bags, Stock and Quotations',
    'version': '20.0.1.0.0',
    'category': 'Sales/Point of Sale',
    'summary': 'Reorder past orders, return by scanning the receipt, gift coupons, fixed and percentage '
               'discounts, bag charges, stock on product cards, quotations from the point of sale and richer '
               'receipts.',
    'description': """
POS Suite Pro by AXSync
=======================
Everyday tools for the point of sale: reorder, return by receipt barcode, credit note policy for returns,
gift coupons with printing and history, fixed or percentage order discounts with limits, bag charges,
stock levels on product cards with an optional block on out-of-stock sales, quotations created from the
point of sale, invoice by default, item count and savings on receipts.
""",
    'author': 'AXSync',
    'website': 'https://axsync.com',
    'support': 'hunain@axsync.com',
    'license': 'OPL-1',
    'price': 40.0,
    'currency': 'USD',
    'depends': ['point_of_sale', 'pos_sale', 'stock'],
    'data': [
                'security/security.xml',
        'security/ir.access.csv',
        'data/products.xml',
        'views/pos_config_views.xml',
        'views/pos_coupon_views.xml',
        'report/coupon_report.xml',
        'receipt/pos_order_receipt.xml',
    ],
    'assets': {
        'point_of_sale._assets_pos': [
            'axs_pos_suite/static/src/**/*',
        ],
    },
    'images': ['static/description/banner.png'],
    'installable': True,
    'application': False,
}
