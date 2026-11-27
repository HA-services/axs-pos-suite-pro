from odoo import _, api, fields, models
from odoo.exceptions import UserError, ValidationError

from .compat import check_read, storable_domain


class PosConfig(models.Model):
    _inherit = 'pos.config'

    # ------------------------------------------------------------------ order history
    axs_reorder = fields.Boolean(
        string='Reorder', default=True,
        help="Adds a Reorder button to the orders screen: the lines of a past order are copied into a new order.")
    axs_return_scan = fields.Boolean(
        string='Return by Receipt Barcode', default=True,
        help="Prints the order reference as a barcode on receipts. Scanning it opens the order, ready for a refund.")
    axs_return_invoice = fields.Selection(
        [('default', 'Odoo default'),
         ('invoiced', 'Credit note when the returned order was invoiced'),
         ('never', 'Never create a credit note')],
        string='Credit Notes for Returns', default='default', required=True,
        help="Odoo default: the cashier decides. Credit note when invoiced: a return of an invoiced order always "
             "creates a credit note. Never: returns are never invoiced, the refund goes through the session.")
    # ------------------------------------------------------------------ bags
    axs_bag = fields.Boolean(string='Bag Charges')
    axs_bag_product_ids = fields.Many2many(
        'product.product', 'axs_pos_config_bag_product_rel', 'config_id', 'product_id',
        string='Bag Products', domain=[('sale_ok', '=', True)],
        help="Products offered by the Bag button, for example small and large bags.")
    # ------------------------------------------------------------------ discounts
    axs_discount = fields.Boolean(string='Fixed and Percentage Discounts')
    axs_discount_product_id = fields.Many2one(
        'product.product', string='Order Discount Product', domain=[('sale_ok', '=', True)],
        help="Product used for the discount line of the order.")
    axs_discount_max_percent = fields.Float(
        string='Maximum Discount (%)', default=100.0,
        help="Highest percentage a cashier can give on an order. 100 means no limit.")
    axs_discount_max_amount = fields.Float(
        string='Maximum Discount Amount', default=0.0,
        help="Highest fixed amount a cashier can give on an order. 0 means no limit.")
    # ------------------------------------------------------------------ coupons
    axs_coupon = fields.Boolean(string='Gift Coupons')
    axs_coupon_product_id = fields.Many2one(
        'product.product', string='Coupon Product', domain=[('sale_ok', '=', True)],
        help="Product used for the coupon line of the order.")
    # ------------------------------------------------------------------ quotations
    axs_quotation = fields.Boolean(
        string='Create Quotations',
        help="Adds a Quotation button that saves the current order as a sales quotation for the customer.")
    axs_quotation_confirm = fields.Boolean(
        string='Confirm Created Orders',
        help="Confirms the created sales order instead of leaving it as a quotation.")
    # ------------------------------------------------------------------ stock
    axs_stock = fields.Boolean(
        string='Show Stock on Products',
        help="Shows the quantity of storable products on the product cards.")
    axs_stock_source = fields.Selection(
        [('session', 'Location of this point of sale'),
         ('warehouse', 'Warehouse'),
         ('location', 'Stock location')],
        string='Stock From', default='session', required=True)
    axs_stock_warehouse_id = fields.Many2one('stock.warehouse', string='Stock Warehouse')
    axs_stock_location_id = fields.Many2one(
        'stock.location', string='Stock Location', domain=[('usage', '=', 'internal')])
    axs_stock_type = fields.Selection(
        [('on_hand', 'On hand'),
         ('available', 'Available (on hand minus reserved)'),
         ('forecast', 'Forecasted (with incoming and outgoing)')],
        string='Quantity Shown', default='available', required=True)
    axs_stock_deny = fields.Boolean(
        string='Block Out-of-Stock Sales',
        help="The cashier cannot sell more than the quantity shown on the product.")
    axs_stock_low = fields.Float(
        string='Low Stock Below', default=5.0,
        help="Quantities at or below this value are shown in orange.")
    # ------------------------------------------------------------------ invoicing and receipt
    axs_invoice_default = fields.Boolean(
        string='Invoice by Default',
        help="Orders with a customer are invoiced after payment unless the cashier turns it off.")
    axs_receipt_count = fields.Boolean(string='Item Count on Receipt', default=True)
    axs_receipt_savings = fields.Boolean(
        string='Savings on Receipt', default=True,
        help="Shows the total of the discounts and coupons of the order on the receipt.")

    @api.constrains('axs_discount_max_percent', 'axs_discount_max_amount', 'axs_stock_source',
                    'axs_stock_warehouse_id', 'axs_stock_location_id',
                    'axs_discount_product_id', 'axs_coupon_product_id')
    def _check_axs_settings(self):
        for config in self:
            if not 0 <= config.axs_discount_max_percent <= 100:
                raise ValidationError(_("The maximum discount must be between 0 and 100%."))
            if config.axs_discount_max_amount < 0:
                raise ValidationError(_("The maximum discount amount cannot be negative."))
            if (config.axs_discount_product_id and config.axs_discount_product_id == config.axs_coupon_product_id):
                raise ValidationError(_("Use different products for discounts and coupons."))
            if config.axs_stock and config.axs_stock_source == 'warehouse' and not config.axs_stock_warehouse_id:
                raise ValidationError(_("Choose the warehouse whose stock is shown."))
            if config.axs_stock and config.axs_stock_source == 'location' and not config.axs_stock_location_id:
                raise ValidationError(_("Choose the location whose stock is shown."))

    def _axs_special_products(self):
        configs = self.search([])
        return (configs.mapped('axs_bag_product_ids') | configs.mapped('axs_discount_product_id')
                | configs.mapped('axs_coupon_product_id'))

    def _get_special_products(self):
        return super()._get_special_products() | self._axs_special_products()

    def _get_available_product_domain(self):
        # Odoo 17 and 18 load the point of sale products with this domain: add bags, discount and coupon products
        domain = super()._get_available_product_domain()
        ids = self._axs_special_products().ids
        if not ids:
            return domain
        from odoo.osv.expression import OR  # only Odoo 17 and 18 call this method
        return OR([list(domain), [('id', 'in', ids)]])

    def open_ui(self):
        for config in self:
            missing = []
            if config.axs_discount and not config.axs_discount_product_id:
                missing.append(_("a discount product"))
            if config.axs_coupon and not config.axs_coupon_product_id:
                missing.append(_("a coupon product"))
            if config.axs_bag and not config.axs_bag_product_ids:
                missing.append(_("at least one bag product"))
            if missing:
                raise UserError(_("POS Suite settings of %(pos)s need %(what)s.",
                                  pos=config.name, what=", ".join(missing)))
        return super().open_ui()

    # ------------------------------------------------------------------ stock levels
    def _axs_stock_location(self):
        self.ensure_one()
        if self.axs_stock_source == 'warehouse':
            return self.axs_stock_warehouse_id.lot_stock_id
        if self.axs_stock_source == 'location':
            return self.axs_stock_location_id
        return self.picking_type_id.default_location_src_id

    def axs_stock_levels(self, product_ids=None):
        """Quantities shown in the point of sale, for storable products.

        :returns: ``{'products': {product_id: qty}, 'templates': {template_id: qty}}``, the template
            quantity being the sum of its variants
        """
        self.ensure_one()
        check_read(self)
        location = self._axs_stock_location()
        if not self.axs_stock or not location:
            return {'products': {}, 'templates': {}}
        domain = [('available_in_pos', '=', True)] + storable_domain(self.env)
        if product_ids:
            domain.append(('id', 'in', list(product_ids)))
        Product = self.env['product.product'].with_context(location=location.id)
        products = Product.search(domain)
        field = {'on_hand': 'qty_available', 'available': 'free_qty', 'forecast': 'virtual_available'}[
            self.axs_stock_type]
        levels = {'products': {}, 'templates': {}}
        for product in products:
            qty = product[field]
            levels['products'][product.id] = qty
            templates = levels['templates']
            templates[product.product_tmpl_id.id] = templates.get(product.product_tmpl_id.id, 0.0) + qty
        return levels

    # ------------------------------------------------------------------ quotations
    def axs_create_sale_order(self, payload):
        """Create a sales quotation (or a confirmed order) from the lines of a point of sale order.

        :param dict payload: ``partner_id``, ``pricelist_id``, ``note`` and ``lines``, a list of
            ``{product_id, qty, price_unit, discount, note}``
        :returns: ``{id, name, state}`` of the sales order
        """
        self.ensure_one()
        check_read(self)
        if not self.axs_quotation:
            raise UserError(_("Quotations are not enabled on this point of sale."))
        partner = self.env['res.partner'].browse(payload.get('partner_id') or 0).exists()
        if not partner:
            raise UserError(_("Select a customer before creating a quotation."))
        lines = [line for line in payload.get('lines') or [] if line.get('qty')]
        if not lines:
            raise UserError(_("The order is empty."))
        products = self.env['product.product'].browse([line['product_id'] for line in lines]).exists()
        if len(products) != len({line['product_id'] for line in lines}):
            raise UserError(_("Some products of the order no longer exist."))
        vals = {
            'partner_id': partner.id,
            'company_id': self.company_id.id,
            'user_id': self.env.uid,
            'origin': self.name,
            'note': payload.get('note') or False,
            'order_line': [(0, 0, {
                'product_id': line['product_id'],
                'product_uom_qty': line['qty'],
                'price_unit': line.get('price_unit', 0.0),
                'discount': line.get('discount') or 0.0,
                **({'name': line['note']} if line.get('note') else {}),
            }) for line in lines],
        }
        pricelist = self.env['product.pricelist'].browse(payload.get('pricelist_id') or 0).exists()
        if pricelist:
            vals['pricelist_id'] = pricelist.id
        if self.crm_team_id:
            vals['team_id'] = self.crm_team_id.id
        # Point of sale users are not necessarily sales users: the order is created on their behalf.
        order = self.env['sale.order'].sudo().with_company(self.company_id).create(vals)
        for line, data in zip(order.order_line, lines):
            # the prices of the point of sale win over the price list of the quotation
            line.write({'price_unit': data.get('price_unit', line.price_unit), 'discount': data.get('discount') or 0.0})
        if self.axs_quotation_confirm:
            order.action_confirm()
        order.message_post(body=_("Created from the point of sale %s.", self.name))
        return {'id': order.id, 'name': order.name, 'state': order.state}
