import secrets

from odoo import _, api, fields, models
from odoo.exceptions import ValidationError
from odoo.tools import format_amount

from .code128 import code128_data_uri
from .compat import check_read

CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'  # no 0/O or 1/I to avoid reading mistakes


def new_code(prefix='', length=8):
    return (prefix or '') + ''.join(secrets.choice(CODE_ALPHABET) for _i in range(length))


class PosCoupon(models.Model):
    _name = 'axs.pos.coupon'
    _description = 'POS Gift Coupon'
    _inherit = ['mail.thread']
    _order = 'id desc'
    _rec_name = 'code'

    code = fields.Char(required=True, copy=False, tracking=True, default=lambda self: new_code('GC-'),
                       help="Code typed or scanned at the point of sale. Letters are not case sensitive.")
    name = fields.Char(string='Description', help="Shown on the printed coupon, for example 'Spring promotion'.")
    active = fields.Boolean(default=True, tracking=True)
    company_id = fields.Many2one('res.company', required=True, default=lambda self: self.env.company)
    currency_id = fields.Many2one(related='company_id.currency_id')
    kind = fields.Selection([('fixed', 'Fixed amount'), ('percent', 'Percentage')], string='Type',
                            required=True, default='fixed', tracking=True)
    value = fields.Float(required=True, tracking=True, help="Amount or percentage taken off the order.")
    min_amount = fields.Monetary(string='Minimum Order', currency_field='currency_id',
                                 help="The order total must reach this amount. 0 means no minimum.")
    date_start = fields.Date(string='Valid From')
    date_end = fields.Date(string='Expires On', tracking=True)
    max_uses = fields.Integer(string='Uses Allowed', default=1, tracking=True,
                              help="How many orders can use the coupon. 0 means unlimited.")
    partner_ids = fields.Many2many('res.partner', string='Customers',
                                   help="Only these customers can use the coupon. Empty means any customer.")
    config_ids = fields.Many2many('pos.config', string='Points of Sale',
                                  help="Only these points of sale accept the coupon. Empty means all.")
    use_ids = fields.One2many('axs.pos.coupon.use', 'coupon_id', string='Uses')
    use_count = fields.Integer(string='Times Used', compute='_compute_use', store=True)
    amount_used = fields.Monetary(string='Total Discount Given', currency_field='currency_id',
                                  compute='_compute_use', store=True)
    state = fields.Selection([('valid', 'Valid'), ('used', 'Used up'), ('expired', 'Expired'),
                              ('archived', 'Archived')], compute='_compute_state', search='_search_state')
    note = fields.Text(string='Internal Notes')

    _code_company_uniq = models.Constraint(
        'unique(code, company_id)',
        'The coupon code must be unique.',
    )

    @api.depends('use_ids', 'use_ids.amount')
    def _compute_use(self):
        for coupon in self:
            coupon.use_count = len(coupon.use_ids)
            coupon.amount_used = sum(coupon.use_ids.mapped('amount'))

    @api.depends('active', 'use_count', 'max_uses', 'date_end')
    def _compute_state(self):
        today = fields.Date.context_today(self)
        for coupon in self:
            if not coupon.active:
                coupon.state = 'archived'
            elif coupon.date_end and coupon.date_end < today:
                coupon.state = 'expired'
            elif coupon.max_uses and coupon.use_count >= coupon.max_uses:
                coupon.state = 'used'
            else:
                coupon.state = 'valid'

    _STATE_SQL = {
        'valid': "active AND (date_end IS NULL OR date_end >= %(today)s) AND (max_uses = 0 OR use_count < max_uses)",
        'used': "active AND (date_end IS NULL OR date_end >= %(today)s) AND max_uses > 0 AND use_count >= max_uses",
        'expired': "active AND date_end < %(today)s",
        'archived': "NOT active",
    }

    def _search_state(self, operator, value):
        if operator not in ('=', '!=', 'in', 'not in'):
            raise ValidationError(_("Unsupported search on the coupon state."))
        values = [value] if isinstance(value, str) else list(value)
        conditions = [self._STATE_SQL[v] for v in values if v in self._STATE_SQL]
        ids = []
        if conditions:
            self.flush_model(['active', 'date_end', 'max_uses', 'use_count'])
            # the state compares two columns (uses and uses allowed): one indexed query instead of reading every coupon
            self.env.cr.execute(
                'SELECT id FROM axs_pos_coupon WHERE ' + ' OR '.join('(%s)' % c for c in conditions),
                {'today': fields.Date.context_today(self)})
            ids = [row[0] for row in self.env.cr.fetchall()]
        op = 'in' if operator in ('=', 'in') else 'not in'
        return [('id', op, ids)]

    @api.constrains('kind', 'value', 'max_uses', 'date_start', 'date_end', 'min_amount')
    def _check_coupon(self):
        for coupon in self:
            if coupon.value <= 0:
                raise ValidationError(_("The coupon value must be positive."))
            if coupon.kind == 'percent' and coupon.value > 100:
                raise ValidationError(_("A percentage coupon cannot exceed 100%."))
            if coupon.max_uses < 0 or coupon.min_amount < 0:
                raise ValidationError(_("Uses allowed and minimum order cannot be negative."))
            if coupon.date_start and coupon.date_end and coupon.date_end < coupon.date_start:
                raise ValidationError(_("The expiry date is before the start date."))

    @api.model_create_multi
    def create(self, vals_list):
        for vals in vals_list:
            if vals.get('code'):
                vals['code'] = vals['code'].strip().upper()
        return super().create(vals_list)

    def write(self, vals):
        if vals.get('code'):
            vals['code'] = vals['code'].strip().upper()
        return super().write(vals)

    # ------------------------------------------------------------------ point of sale
    def _axs_refusal(self, config, partner, amount):
        """Reason why the coupon cannot be used, or False."""
        self.ensure_one()
        today = fields.Date.context_today(self)
        if not self.active:
            return _("This coupon is no longer valid.")
        if self.company_id != config.company_id:
            return _("This coupon belongs to another company.")
        if self.config_ids and config not in self.config_ids:
            return _("This coupon cannot be used at this point of sale.")
        if self.date_start and self.date_start > today:
            return _("This coupon is valid from %s.", fields.Date.to_string(self.date_start))
        if self.date_end and self.date_end < today:
            return _("This coupon expired on %s.", fields.Date.to_string(self.date_end))
        if self.max_uses and self.use_count >= self.max_uses:
            return _("This coupon has already been used.")
        if self.partner_ids and partner not in self.partner_ids:
            if not partner:
                return _("Select the customer this coupon was issued to.")
            return _("This coupon was issued to another customer.")
        if self.min_amount and amount < self.min_amount:
            return _("This coupon needs an order of at least %s.",
                     format_amount(self.env, self.min_amount, self.currency_id))
        return False

    @api.model
    def axs_check_for_pos(self, code, config_id, partner_id=False, amount=0.0):
        """Check a coupon code typed or scanned at the point of sale.

        :returns: ``{'ok': True, 'coupon': {...}}`` or ``{'ok': False, 'message': ...}``
        """
        config = self.env['pos.config'].browse(config_id).exists()
        if not config:
            return {'ok': False, 'message': _("Unknown point of sale.")}
        check_read(config)
        code = (code or '').strip().upper()
        if not code:
            return {'ok': False, 'message': _("Enter a coupon code.")}
        coupon = self.sudo().with_context(active_test=False).search(
            [('code', '=', code), ('company_id', '=', config.company_id.id)], limit=1)
        if not coupon:
            return {'ok': False, 'message': _("No coupon found with the code %s.", code)}
        partner = self.env['res.partner'].browse(partner_id or 0).exists()
        refusal = coupon._axs_refusal(config, partner, amount or 0.0)
        if refusal:
            return {'ok': False, 'message': refusal}
        return {'ok': True, 'coupon': {
            'id': coupon.id, 'code': coupon.code, 'kind': coupon.kind, 'value': coupon.value,
            'name': coupon.name or '',
        }}

    def _axs_barcode_uri(self):
        self.ensure_one()
        return code128_data_uri(self.code)

    def action_print(self):
        return self.env.ref('axs_pos_suite.action_report_pos_coupon').report_action(self)


class PosCouponUse(models.Model):
    _name = 'axs.pos.coupon.use'
    _description = 'POS Gift Coupon Use'
    _order = 'id desc'

    coupon_id = fields.Many2one('axs.pos.coupon', required=True, ondelete='cascade', index=True)
    order_id = fields.Many2one('pos.order', string='Order', required=True, ondelete='cascade', index=True)
    partner_id = fields.Many2one(related='order_id.partner_id', store=True, string='Customer')
    config_id = fields.Many2one(related='order_id.config_id', store=True, string='Point of Sale')
    date = fields.Datetime(related='order_id.date_order', store=True)
    company_id = fields.Many2one(related='coupon_id.company_id', store=True)
    currency_id = fields.Many2one(related='company_id.currency_id')
    amount = fields.Monetary(string='Discount', currency_field='currency_id')

    _coupon_order_uniq = models.Constraint(
        'unique(coupon_id, order_id)',
        'A coupon is used once per order.',
    )
