from datetime import timedelta

from odoo import fields
from odoo.exceptions import AccessError, UserError, ValidationError
from odoo.tests import tagged
from odoo.tools import mute_logger

from odoo.addons.point_of_sale.tests.common import TestPoSCommon


@tagged('post_install', '-at_install', 'axs_pos')
class TestPosSuite(TestPoSCommon):

    @classmethod
    def setUpClass(cls, *args, **kwargs):
        super().setUpClass(*args, **kwargs)
        cls.product_a = cls.create_product('AXS Product A', cls.categ_basic, 30.0, 10.0)
        cls.product_b = cls.create_product('AXS Product B', cls.categ_basic, 20.0, 5.0)
        cls.discount_product = cls.env.ref('axs_pos_suite.product_discount')
        cls.coupon_product = cls.env.ref('axs_pos_suite.product_coupon')
        cls.bag = cls.env.ref('axs_pos_suite.product_bag')
        cls.Coupon = cls.env['axs.pos.coupon']

    def setUp(self):
        super().setUp()
        self.config = self.basic_config
        self.config.write({
            'axs_discount': True, 'axs_discount_product_id': self.discount_product.id,
            'axs_coupon': True, 'axs_coupon_product_id': self.coupon_product.id,
            'axs_bag': True, 'axs_bag_product_ids': [(6, 0, self.bag.ids)],
            'axs_quotation': True,
        })

    # ------------------------------------------------------------------ helpers
    def _order_data(self, lines, customer=False, extra_line_values=None, uid=None):
        """UI order data with optional extra values per line (index -> dict)."""
        data = self.create_ui_order_data(lines, customer=customer)
        order = data['data'] if 'data' in data else data
        ui_lines = order['lines']
        for index, values in (extra_line_values or {}).items():
            ui_lines[index][2].update(values)
        if extra_line_values:
            # keep the order totals and the payment in line with the changed prices
            total = sum(line[2]['price_subtotal_incl'] for line in ui_lines)
            order['amount_total'] = order['amount_paid'] = total
            payments = order.get('statement_ids') or order.get('payment_ids') or []
            if payments:
                payments[0][2]['amount'] = total
        return data

    def _sync(self, data):
        Order = self.env['pos.order']
        if hasattr(Order, 'sync_from_ui'):  # Odoo 18+: the response also holds the refunded orders
            ids = [order['id'] for order in Order.sync_from_ui([data])['pos.order']]
            return Order.browse(ids).filtered(lambda order: order.uuid == data.get('uuid')) or Order.browse(ids)[:1]
        ids = [order['id'] for order in Order.create_from_ui([data])]
        return Order.browse(ids)

    # ------------------------------------------------------------------ coupons
    def test_coupon_checks(self):
        today = fields.Date.context_today(self.Coupon)
        Coupon = self.Coupon
        valid = Coupon.create({'code': ' qa-valid ', 'kind': 'fixed', 'value': 10, 'max_uses': 0})
        self.assertEqual(valid.code, 'QA-VALID', "codes are stored trimmed and in capitals")
        Coupon.create({'code': 'QA-OLD', 'kind': 'fixed', 'value': 5, 'date_end': today - timedelta(days=1)})
        Coupon.create({'code': 'QA-LATER', 'kind': 'fixed', 'value': 5, 'date_start': today + timedelta(days=3)})
        Coupon.create({'code': 'QA-MIN', 'kind': 'fixed', 'value': 5, 'min_amount': 100})
        Coupon.create({'code': 'QA-VIP', 'kind': 'percent', 'value': 20, 'partner_ids': [(6, 0, self.customer.ids)]})
        Coupon.create({'code': 'QA-SHOP', 'kind': 'percent', 'value': 20,
                       'config_ids': [(6, 0, self.config.copy({'name': 'Other shop'}).ids)]})
        check = lambda code, partner=False, amount=50: Coupon.axs_check_for_pos(code, self.config.id, partner, amount)
        self.assertTrue(check('qa-valid')['ok'])
        self.assertEqual(check('QA-VALID')['coupon']['value'], 10)
        self.assertIn('No coupon found', check('NOPE')['message'])
        self.assertIn('expired', check('QA-OLD')['message'])
        self.assertIn('valid from', check('QA-LATER')['message'])
        self.assertIn('at least', check('QA-MIN')['message'])
        self.assertTrue(check('QA-MIN', amount=150)['ok'])
        self.assertIn('Select the customer', check('QA-VIP')['message'])
        self.assertIn('another customer', check('QA-VIP', self.other_customer.id)['message'])
        self.assertTrue(check('QA-VIP', self.customer.id)['ok'])
        self.assertIn('this point of sale', check('QA-SHOP')['message'])
        expired = Coupon.search([('code', '=', 'QA-OLD')])
        self.assertIn(expired, Coupon.search([('state', '=', 'expired')]))
        self.assertNotIn(expired, Coupon.search([('state', '=', 'valid')]))
        self.assertIn(valid, Coupon.search([('state', 'in', ['valid', 'used'])]))
        valid.active = False
        self.assertIn('no longer valid', check('QA-VALID')['message'])
        self.assertIn(valid, Coupon.with_context(active_test=False).search([('state', '=', 'archived')]))

    def test_coupon_constraints(self):
        with self.assertRaises(ValidationError):
            self.Coupon.create({'code': 'QA-BAD', 'kind': 'percent', 'value': 120})
        with self.assertRaises(ValidationError):
            self.Coupon.create({'code': 'QA-ZERO', 'kind': 'fixed', 'value': 0})
        today = fields.Date.context_today(self.Coupon)
        with self.assertRaises(ValidationError):
            self.Coupon.create({'code': 'QA-DATES', 'kind': 'fixed', 'value': 1,
                                'date_start': today, 'date_end': today - timedelta(days=1)})
        self.Coupon.create({'code': 'QA-DUP', 'kind': 'fixed', 'value': 1})
        with self.assertRaises(Exception), mute_logger('odoo.sql_db'):
            with self.cr.savepoint():
                self.Coupon.create({'code': 'qa-dup', 'kind': 'fixed', 'value': 1})

    def test_coupon_use_recorded_once(self):
        coupon = self.Coupon.create({'code': 'QA-ONCE', 'kind': 'fixed', 'value': 5, 'max_uses': 1})
        self.open_new_session()
        data = self._order_data([(self.product_a, 1), (self.coupon_product, 1)],
                                extra_line_values={1: {'axs_coupon_code': 'QA-ONCE', 'price_unit': -5.0,
                                                       'price_subtotal': -5.0, 'price_subtotal_incl': -5.0}})
        order = self._sync(data)
        self.assertEqual(order.axs_coupon_use_ids.coupon_id, coupon)
        self.assertAlmostEqual(order.axs_coupon_use_ids.amount, 5.0)
        self.assertEqual(coupon.use_count, 1)
        self.assertEqual(coupon.state, 'used')
        self.assertIn(coupon, self.Coupon.search([('state', '=', 'used')]))
        self.assertNotIn(coupon, self.Coupon.search([('state', '!=', 'used')]))
        self.assertIn('already been used', self.Coupon.axs_check_for_pos('QA-ONCE', self.config.id, False, 50)['message'])
        if 'pos.order.receipt' in self.env:  # Odoo 20 prints receipts from server data too
            receipt = order.order_receipt_generate_data()['extra_data']
            self.assertEqual(receipt['axs']['coupons'], 'QA-ONCE')
            self.assertTrue(receipt['axs']['barcode'].startswith('data:image/svg+xml;base64,'))
            self.assertTrue(receipt['axs']['savings'])
            self.assertEqual(receipt['total_item_count'], 1, "the coupon line is not an item")
            html = order.order_receipt_generate_html()
            self.assertIn('QA-ONCE', str(html))
        # used again (offline sale): the order is kept and the coupon notes it
        data2 = self._order_data([(self.product_b, 1), (self.coupon_product, 1)],
                                 extra_line_values={1: {'axs_coupon_code': 'QA-ONCE', 'price_unit': -5.0,
                                                        'price_subtotal': -5.0, 'price_subtotal_incl': -5.0}})
        self._sync(data2)
        self.assertEqual(coupon.use_count, 2)
        self.assertTrue(any('beyond' in (message.body or '') for message in coupon.message_ids))

    def test_coupon_generation(self):
        wizard = self.env['axs.pos.coupon.generate'].create({
            'count': 25, 'prefix': 'spring-', 'kind': 'percent', 'value': 10, 'max_uses': 1})
        action = wizard.action_generate()
        coupons = self.Coupon.search(action['domain'])
        self.assertEqual(len(coupons), 25)
        self.assertEqual(len(set(coupons.mapped('code'))), 25)
        self.assertTrue(all(code.startswith('SPRING-') for code in coupons.mapped('code')))
        personal = self.env['axs.pos.coupon.generate'].create({
            'prefix': 'VIP-', 'kind': 'fixed', 'value': 15,
            'partner_ids': [(6, 0, (self.customer | self.other_customer).ids)]}).action_generate()
        coupons = self.Coupon.search(personal['domain'])
        self.assertEqual(len(coupons), 2)
        self.assertEqual(coupons.mapped('partner_ids'), self.customer | self.other_customer)
        with self.assertRaises(UserError):
            self.env['axs.pos.coupon.generate'].create({'count': 0, 'kind': 'fixed', 'value': 1}).action_generate()
        html = self.env['ir.actions.report']._render_qweb_html(
            'axs_pos_suite.report_pos_coupon', coupons.ids)[0].decode()
        self.assertIn(coupons[0].code, html)
        self.assertIn('Gift Coupon', html)
        # a database without a document layout first opens the layout configurator
        self.assertIn(coupons[0].action_print()['type'], ('ir.actions.report', 'ir.actions.act_window'))

    def test_coupon_access(self):
        user = self.env['res.users'].create({
            'name': 'AXS Cashier', 'login': 'axs_cashier', 'email': 'cashier@example.com',
            'company_id': self.env.company.id, 'company_ids': [(6, 0, self.env.company.ids)],
        })
        groups = [(6, 0, [self.env.ref('base.group_user').id, self.env.ref('point_of_sale.group_pos_user').id])]
        user.write({'group_ids': groups} if 'group_ids' in user._fields else {'groups_id': groups})
        self.assertFalse(user.has_group('point_of_sale.group_pos_manager'))
        coupon = self.Coupon.create({'code': 'QA-READ', 'kind': 'fixed', 'value': 3})
        self.assertEqual(coupon.with_user(user).value, 3, "cashiers read coupons")
        with self.assertRaises(AccessError):
            self.Coupon.with_user(user).create({'code': 'QA-NO', 'kind': 'fixed', 'value': 3})
        with self.assertRaises(AccessError):
            coupon.with_user(user).value = 100
        result = self.Coupon.with_user(user).axs_check_for_pos('QA-READ', self.config.id, False, 20)
        self.assertTrue(result['ok'], "the point of sale checks coupons for cashiers")

    # ------------------------------------------------------------------ settings and products
    def test_settings_constraints(self):
        with self.assertRaises(ValidationError):
            self.config.axs_discount_max_percent = 120
        with self.assertRaises(ValidationError):
            self.config.axs_coupon_product_id = self.discount_product
        with self.assertRaises(ValidationError):
            self.config.write({'axs_stock': True, 'axs_stock_source': 'location', 'axs_stock_location_id': False})
        specials = self.config._axs_special_products()
        self.assertTrue({self.discount_product, self.coupon_product, self.bag} <= set(specials))
        self.config.axs_coupon_product_id = False
        with self.assertRaises(UserError):
            self.config.open_ui()

    # ------------------------------------------------------------------ stock
    def test_stock_levels(self):
        location = self.config.picking_type_id.default_location_src_id
        warehouse_location = self.env['stock.location'].create({
            'name': 'AXS Shelf', 'usage': 'internal', 'location_id': location.id})
        for product in (self.product_a, self.product_b):
            if 'is_storable' in product._fields:
                product.is_storable = True
            else:
                product.detailed_type = 'product'
        Quant = self.env['stock.quant']
        Quant._update_available_quantity(self.product_a, location, 7)
        Quant._update_available_quantity(self.product_b, warehouse_location, 4)
        self.assertEqual(self.config.axs_stock_levels(), {'products': {}, 'templates': {}}, "off by default")
        self.config.write({'axs_stock': True, 'axs_stock_source': 'session', 'axs_stock_type': 'on_hand'})
        levels = self.config.axs_stock_levels()['products']
        self.assertEqual(levels[self.product_a.id], 7)
        self.assertEqual(levels[self.product_b.id], 4, "child locations are included")
        self.config.write({'axs_stock_source': 'location', 'axs_stock_location_id': warehouse_location.id})
        levels = self.config.axs_stock_levels()
        self.assertEqual(levels['products'][self.product_a.id], 0)
        self.assertEqual(levels['products'][self.product_b.id], 4)
        self.assertEqual(levels['templates'][self.product_b.product_tmpl_id.id], 4)
        self.config.write({'axs_stock_source': 'session', 'axs_stock_type': 'available'})
        self.assertEqual(self.config.axs_stock_levels(product_ids=self.product_a.ids)['products'], {self.product_a.id: 7})

    # ------------------------------------------------------------------ quotations
    def test_create_quotation(self):
        payload = {
            'partner_id': self.customer.id,
            'note': 'Deliver on Monday',
            'lines': [
                {'product_id': self.product_a.id, 'qty': 2, 'price_unit': 25.0, 'discount': 10},
                {'product_id': self.product_b.id, 'qty': 1, 'price_unit': 20.0, 'note': 'Gift wrap'},
                {'product_id': self.product_b.id, 'qty': 0, 'price_unit': 20.0},
            ],
        }
        result = self.config.axs_create_sale_order(payload)
        order = self.env['sale.order'].browse(result['id'])
        self.assertEqual(order.partner_id, self.customer)
        self.assertEqual(order.state, 'draft')
        self.assertEqual(order.origin, self.config.name)
        self.assertEqual(len(order.order_line), 2, "lines without quantity are skipped")
        line = order.order_line.filtered(lambda l: l.product_id == self.product_a)
        self.assertEqual((line.product_uom_qty, line.price_unit, line.discount), (2, 25.0, 10))
        self.config.axs_quotation_confirm = True
        result = self.config.axs_create_sale_order(payload)
        self.assertEqual(self.env['sale.order'].browse(result['id']).state, 'sale')
        with self.assertRaises(UserError):
            self.config.axs_create_sale_order(dict(payload, partner_id=False))
        with self.assertRaises(UserError):
            self.config.axs_create_sale_order(dict(payload, lines=[]))
        self.config.axs_quotation = False
        with self.assertRaises(UserError):
            self.config.axs_create_sale_order(payload)

    # ------------------------------------------------------------------ returns
    def test_return_credit_note_policy(self):
        self.config.axs_return_invoice = 'invoiced'
        self.open_new_session()
        data = self.create_ui_order_data([(self.product_a, 1)], customer=self.customer, is_invoiced=True)
        original = self._sync(data)
        self.assertTrue(original.account_move, "the original order is invoiced")
        line = original.lines[0]
        refund_data = self._order_data([(self.product_a, -1)], customer=self.customer,
                                       extra_line_values={0: {'refunded_orderline_id': line.id, 'price_subtotal': -30.0,
                                                              'price_subtotal_incl': -30.0}})
        refund = self._sync(refund_data)
        self.assertTrue(refund.to_invoice, "a return of an invoiced order gets a credit note")
        self.assertTrue(refund.account_move)
        self.assertEqual(refund.account_move.move_type, 'out_refund')

        self.config.axs_return_invoice = 'never'
        refund_data = self._order_data([(self.product_a, -1)], customer=self.customer,
                                       extra_line_values={0: {'refunded_orderline_id': line.id, 'price_subtotal': -30.0,
                                                              'price_subtotal_incl': -30.0}})
        if 'data' in refund_data:
            refund_data['data']['to_invoice'] = True
        else:
            refund_data['to_invoice'] = True
        refund = self._sync(refund_data)
        self.assertFalse(refund.to_invoice)
        self.assertFalse(refund.account_move, "returns are never invoiced with this policy")

    def test_normal_sale_untouched(self):
        self.config.write({'axs_return_invoice': 'never'})
        self.open_new_session()
        order = self._sync(self.create_ui_order_data([(self.product_a, 1)], customer=self.customer, is_invoiced=True))
        self.assertTrue(order.account_move, "the return policy does not change normal sales")
        self.assertFalse(order.axs_coupon_use_ids)
