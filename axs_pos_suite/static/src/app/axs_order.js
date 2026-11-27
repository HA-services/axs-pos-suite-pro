/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { Order, Orderline } from "@point_of_sale/app/store/models";
import { code128DataUri } from "@axs_pos_suite/code128";

patch(Orderline.prototype, {
    init_from_JSON(json) {
        super.init_from_JSON(...arguments);
        this.axs_coupon_code = json.axs_coupon_code || false;
    },
    export_as_JSON() {
        const json = super.export_as_JSON(...arguments);
        json.axs_coupon_code = this.axs_coupon_code || false;
        return json;
    },
});

patch(Order.prototype, {
    async add_product(product, options = {}) {
        const line = await super.add_product(...arguments);
        if (this.pos.config.axs_stock_deny) {
            this.pos.axsCheckAddedStock(this, product, options?.quantity || 1);
        }
        return line;
    },
    async pay() {
        const problems = this.pos.axsStockProblems(this);
        if (problems.length) {
            this.pos.axsAlert(_t("Not enough stock"), problems.join("\n"));
            return;
        }
        return super.pay(...arguments);
    },
    set_partner(partner) {
        super.set_partner(...arguments);
        if (partner && this.pos.config.axs_invoice_default && !this.finalized && !this._isRefundOrder?.()) {
            this.set_to_invoice(true);
        }
    },
    axsReceiptData() {
        const config = this.pos.config;
        const lines = [...this.get_orderlines()];
        const discountProduct = config.axs_discount_product_id?.[0];
        const tip = config.tip_product_id?.[0];
        const isReduction = (line) =>
            Boolean(line.axs_coupon_code) || line.get_product().id === discountProduct;
        const itemCount = lines
            .filter((line) => !isReduction(line) && line.get_product().id !== tip && !line.comboParent)
            .reduce((sum, line) => sum + line.get_quantity(), 0);
        const reductions = -lines
            .filter(isReduction)
            .reduce((sum, line) => sum + line.get_all_prices().priceWithTax, 0);
        const coupons = [...new Set(lines.map((line) => line.axs_coupon_code).filter(Boolean))];
        const code = (this.name || "").replace(/^Order /, "");
        const rounded = Math.round(itemCount * 1000) / 1000;
        return {
            showCount: config.axs_receipt_count,
            itemCount,
            itemCountLabel: String(Number.isInteger(rounded) ? Math.round(rounded) : rounded),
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
        data.axs.savings += data.total_discount || 0;
        data.axs.showSavings = this.pos.config.axs_receipt_savings && data.axs.savings > 0.000001;
        return data;
    },
});
