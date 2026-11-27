/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { code128DataUri } from "@axs_pos_suite/code128";
import { GeneratePrinterData } from "@point_of_sale/app/utils/printer/generate_printer_data";

patch(PosOrder.prototype, {
    setPartner(partner) {
        super.setPartner(...arguments);
        if (partner && this.config_id?.axs_invoice_default && !this.finalized && !this.isRefund) {
            this.setToInvoice(true);
        }
    },
    /** Discount and coupon lines are not items. */
    _isItemCountExcludedLine(line) {
        return (
            super._isItemCountExcludedLine(...arguments) ||
            Boolean(line.axs_coupon_code) ||
            line.product_id?.id === this.config_id.axs_discount_product_id?.id
        );
    },
    /** Values added to the receipt by POS Suite Pro. */
    axsReceiptData() {
        const config = this.config_id;
        const lines = this.getOrderlines();
        const discountProduct = config.axs_discount_product_id?.id;
        const isReduction = (line) => Boolean(line.axs_coupon_code) || line.product_id?.id === discountProduct;
        const tip = config.tip_product_id?.id;
        const itemCount = lines
            .filter((line) => !isReduction(line) && line.product_id?.id !== tip && !line.combo_parent_id)
            .reduce((sum, line) => sum + line.getQuantity(), 0);
        const reductions = -lines
            .filter(isReduction)
            .reduce((sum, line) => sum + line.priceIncl, 0);
        const coupons = [...new Set(lines.map((line) => line.axs_coupon_code).filter(Boolean))];
        const code = this.pos_reference || "";
        const savings = reductions + (this.getTotalDiscount() || 0);
        return {
            showCount: config.axs_receipt_count,
            itemCount,
            itemCountLabel: Number.isInteger(Math.round(itemCount * 1000) / 1000)
                ? String(Math.round(itemCount))
                : String(Math.round(itemCount * 1000) / 1000),
            showSavings: config.axs_receipt_savings && savings > 0.000001,
            savings,
            coupons,
            barcode: config.axs_return_scan && code ? code128DataUri("RET" + code) : false,
            labelCount: _t("Number of items"),
            labelSavings: _t("You saved"),
            labelCoupons: _t("Coupon"),
        };
    },
});

// Odoo 20 prints receipts from a server template filled with this data (mirrored in Python)
patch(GeneratePrinterData.prototype, {
    generateReceiptData() {
        const data = super.generateReceiptData(...arguments);
        const axs = this.order.axsReceiptData();
        data.extra_data = data.extra_data || {};
        data.extra_data.axs = {
            coupons: axs.coupons.join(", "),
            savings: axs.showSavings ? this.formatCurrency(axs.savings) : false,
            barcode: axs.barcode,
        };
        if (!axs.showCount) {
            data.extra_data.total_item_count = false;
        }
        return data;
    },
});
