from odoo import models


class PosSession(models.Model):
    _inherit = 'pos.session'

    def _loader_params_product_product(self):
        """Odoo 16 loads the point of sale products with this domain: add bags, discount and coupon products."""
        params = super()._loader_params_product_product()
        ids = self.config_id._axs_special_products().ids
        if ids:
            from odoo.osv.expression import OR  # only Odoo 16 and 17 call this method
            params['search_params']['domain'] = OR([params['search_params']['domain'], [('id', 'in', ids)]])
        return params

    def _get_pos_ui_product_product(self, params):
        """Odoo 16 may load a limited set of products: make sure the special products are there."""
        result = super()._get_pos_ui_product_product(params)
        loaded = {product['id'] for product in result}
        missing = [pid for pid in self.config_id._axs_special_products().ids if pid not in loaded]
        if missing:
            Product = self.env['product.product'].with_context(**params['context'])
            products = Product.search_read([('id', 'in', missing)], fields=params['search_params']['fields'])
            self._process_pos_ui_product_product(products)
            result.extend(products)
        return result
