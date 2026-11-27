from odoo import _, api, fields, models
from odoo.exceptions import UserError

from ..models.pos_coupon import new_code

MAX_BATCH = 5000


class PosCouponGenerate(models.TransientModel):
    _name = 'axs.pos.coupon.generate'
    _description = 'Generate POS Gift Coupons'

    count = fields.Integer(string='Number of Coupons', default=10, required=True)
    prefix = fields.Char(default='GC-', help="Start of every code, for example SPRING-.")
    name = fields.Char(string='Description')
    company_id = fields.Many2one('res.company', required=True, default=lambda self: self.env.company)
    currency_id = fields.Many2one(related='company_id.currency_id')
    kind = fields.Selection([('fixed', 'Fixed amount'), ('percent', 'Percentage')], string='Type',
                            required=True, default='fixed')
    value = fields.Float(required=True, default=10.0)
    min_amount = fields.Monetary(string='Minimum Order', currency_field='currency_id')
    date_start = fields.Date(string='Valid From')
    date_end = fields.Date(string='Expires On')
    max_uses = fields.Integer(string='Uses Allowed per Coupon', default=1)
    partner_ids = fields.Many2many('res.partner', string='One Coupon per Customer',
                                   help="When customers are chosen, one personal coupon is created for each of them "
                                        "and the number of coupons is ignored.")
    config_ids = fields.Many2many('pos.config', string='Points of Sale')

    @api.model
    def _unique_codes(self, prefix, count, company):
        Coupon = self.env['axs.pos.coupon'].with_context(active_test=False)
        codes = set()
        prefix = (prefix or '').strip().upper()
        while len(codes) < count:
            batch = {new_code(prefix) for _i in range(count - len(codes))} - codes
            taken = set(Coupon.search([('code', 'in', list(batch)), ('company_id', '=', company.id)]).mapped('code'))
            codes |= batch - taken
        return list(codes)

    def action_generate(self):
        self.ensure_one()
        count = len(self.partner_ids) or self.count
        if count <= 0 or count > MAX_BATCH:
            raise UserError(_("Create between 1 and %s coupons at a time.", MAX_BATCH))
        common = {
            'name': self.name, 'company_id': self.company_id.id, 'kind': self.kind, 'value': self.value,
            'min_amount': self.min_amount, 'date_start': self.date_start, 'date_end': self.date_end,
            'max_uses': self.max_uses, 'config_ids': [(6, 0, self.config_ids.ids)],
        }
        codes = self._unique_codes(self.prefix, count, self.company_id)
        partners = self.partner_ids or [False] * count
        coupons = self.env['axs.pos.coupon'].create([
            dict(common, code=code, partner_ids=[(6, 0, [partner.id])] if partner else [])
            for code, partner in zip(codes, partners)
        ])
        return {
            'type': 'ir.actions.act_window',
            'name': _("Generated Coupons"),
            'res_model': 'axs.pos.coupon',
            'view_mode': 'list,form',
            'domain': [('id', 'in', coupons.ids)],
        }
