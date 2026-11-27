/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { code128DataUri } from "@axs_pos_suite/code128";

patch(PosOrder.prototype, {
    set_partner(partner) {
        super.set_partner(...arguments);
        if (partner && this.config_id?.axs_invoice_default && !this.finalized && !this._isRefundOrder?.()) {
            this.set_to_invoice(true);
        }
    },
    /** Values added to the receipt by POS Suite Pro. */
    axsReceiptData() {
        const config = this.config_id;
        const lines = this.get_orderlines();
        const discountProduct = config.axs_discount_product_id?.id;
        const isReduction = (line) => Boolean(line.axs_coupon_code) || line.product_id?.id === discountProduct;
        const tip = config.tip_product_id?.id;
        const itemCount = lines
            .filter((line) => !isReduction(line) && line.product_id?.id !== tip && !line.combo_parent_id)
            .reduce((sum, line) => sum + line.get_quantity(), 0);
        const reductions = -lines
            .filter(isReduction)
            .reduce((sum, line) => sum + line.get_all_prices().priceWithTax, 0);
        const coupons = [...new Set(lines.map((line) => line.axs_coupon_code).filter(Boolean))];
        const code = (this.pos_reference || "").replace(/^Order /, "");
        return {
            showCount: config.axs_receipt_count,
            itemCount,
            itemCountLabel: Number.isInteger(Math.round(itemCount * 1000) / 1000)
                ? String(Math.round(itemCount))
                : String(Math.round(itemCount * 1000) / 1000),
            showSavings: config.axs_receipt_savings && reductions > 0.000001,
            savings: reductions,
            coupons,
            barcode: config.axs_return_scan && code ? code128DataUri("RET" + code) : false,
            labelCount: _t("Number of items"),
            labelSavings: _t("You saved"),
            labelCoupons: _t("Coupon"),
        };
    },
    export_for_printing() {
        const data = super.export_for_printing(...arguments);
        data.axs = this.axsReceiptData();
        // line discounts are part of what the customer saved
        data.axs.savings += data.total_discount || 0;
        data.axs.showSavings = this.config_id.axs_receipt_savings && data.axs.savings > 0.000001;
        return data;
    },
});
