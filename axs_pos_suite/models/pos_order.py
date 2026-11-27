import logging

from odoo import _, api, fields, models
from odoo.tools import format_amount

from .code128 import code128_data_uri

_logger = logging.getLogger(__name__)


class PosOrder(models.Model):
    _inherit = 'pos.order'

    axs_coupon_use_ids = fields.One2many('axs.pos.coupon.use', 'order_id', string='Coupons Used')

    def action_pos_order_paid(self):
        res = super().action_pos_order_paid()
        for order in self:
            order._axs_apply_return_invoice_policy()
            order._axs_record_coupons()
        return res

    def _axs_refunded_orders(self):
        self.ensure_one()
        return self.lines.mapped('refunded_orderline_id.order_id')

    def _axs_apply_return_invoice_policy(self):
        """Apply the credit note policy of the point of sale to a return."""
        self.ensure_one()
        refunded = self._axs_refunded_orders()
        policy = self.config_id.axs_return_invoice
        if not refunded or policy == 'default':
            return
        if policy == 'never':
            self.to_invoice = False
        elif policy == 'invoiced' and self.partner_id and any(refunded.mapped('account_move')):
            self.to_invoice = True

    def _axs_record_coupons(self):
        """Record the coupons used by the order, once."""
        self.ensure_one()
        lines = self.lines.filtered('axs_coupon_code')
        codes = set(lines.mapped('axs_coupon_code'))
        coupons = self.env['axs.pos.coupon'].sudo().with_context(active_test=False).search(
            [('code', 'in', list(codes)), ('company_id', '=', self.company_id.id)])
        for coupon in coupons:
            if coupon in self.axs_coupon_use_ids.mapped('coupon_id'):
                continue
            amount = -sum(lines.filtered(lambda line: line.axs_coupon_code == coupon.code).mapped('price_subtotal_incl'))
            over_limit = coupon.max_uses and coupon.use_count >= coupon.max_uses
            self.env['axs.pos.coupon.use'].sudo().create({
                'coupon_id': coupon.id, 'order_id': self.id, 'amount': amount,
            })
            if over_limit:
                # The point of sale checked the coupon when it was applied; another order used it in the
                # meantime (or offline). The sale is kept and the manager is told.
                coupon.sudo().message_post(body=_(
                    "Used by %s beyond the number of uses allowed.", self.name))
                _logger.info("Coupon %s used beyond its limit by %s", coupon.code, self.name)


class PosOrderLine(models.Model):
    _inherit = 'pos.order.line'

    axs_coupon_code = fields.Char(string='Coupon', readonly=True, index='btree_not_null',
                                  help="Code of the gift coupon this discount line comes from.")

    @api.model
    def _load_pos_data_fields(self, config_id):
        fields_list = super()._load_pos_data_fields(config_id)
        return fields_list + ['axs_coupon_code'] if fields_list else fields_list


class PosOrderReceiptData(models.Model):
    """Odoo 20 builds receipts on the server too (back end reprints, e-mails): same data as the point of sale."""
    _inherit = 'pos.order'

    def _axs_receipt_data(self):
        self.ensure_one()
        config = self.config_id
        reductions = self.lines.filtered(
            lambda line: line.axs_coupon_code or line.product_id == config.axs_discount_product_id)
        savings = -sum(reductions.mapped('price_subtotal_incl'))
        savings += sum(
            line.price_subtotal_incl / (1 - line.discount / 100.0) - line.price_subtotal_incl
            for line in self.lines if 0 < line.discount < 100)
        barcode = False
        if config.axs_return_scan and self.pos_reference:
            barcode = code128_data_uri('RET' + self.pos_reference.replace('Order ', ''))
        return {
            'coupons': ', '.join(sorted(set(self.lines.filtered('axs_coupon_code').mapped('axs_coupon_code')))),
            'savings': (config.axs_receipt_savings and savings > 0.000001
                        and format_amount(self.env, savings, self.currency_id)),
            'barcode': barcode,
        }

    def _is_item_count_excluded_line(self, line):
        return (super()._is_item_count_excluded_line(line) or bool(line.axs_coupon_code)
                or line.product_id == self.config_id.axs_discount_product_id)

    def order_receipt_generate_data(self, basic_receipt=False):
        data = super().order_receipt_generate_data(basic_receipt=basic_receipt)
        data.setdefault('extra_data', {})['axs'] = self._axs_receipt_data()
        if not self.config_id.axs_receipt_count:
            data['extra_data']['total_item_count'] = False
        return data
