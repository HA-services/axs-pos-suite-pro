"""Small helpers for API differences between Odoo 16 and Odoo 20."""


def check_read(records):
    """Raise if the current user cannot read ``records`` (access rights and record rules)."""
    if hasattr(records, 'check_access'):  # Odoo 18+
        records.check_access('read')
    else:
        records.check_access_rights('read')
        records.check_access_rule('read')


def storable_domain(env):
    """Domain of the products whose stock is tracked."""
    fields = env['product.product']._fields
    if 'is_storable' in fields:  # Odoo 18+
        return [('is_storable', '=', True)]
    return [('detailed_type', '=', 'product')]
