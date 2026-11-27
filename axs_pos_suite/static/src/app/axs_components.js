/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { Component } from "@odoo/owl";
import { useService } from "@web/core/utils/hooks";
import { usePos } from "@point_of_sale/app/store/pos_hook";
import { ProductScreen } from "@point_of_sale/app/screens/product_screen/product_screen";
import { ProductCard } from "@point_of_sale/app/generic_components/product_card/product_card";
import { TicketScreen } from "@point_of_sale/app/screens/ticket_screen/ticket_screen";
import { NumberPopup } from "@point_of_sale/app/utils/input_popups/number_popup";
import { SelectionPopup } from "@point_of_sale/app/utils/input_popups/selection_popup";
import { TextInputPopup } from "@point_of_sale/app/utils/input_popups/text_input_popup";
import { ConfirmPopup } from "@point_of_sale/app/utils/confirm_popup/confirm_popup";
import { parseFloat } from "@web/views/fields/parsers";

class AxsButton extends Component {
    setup() {
        this.pos = usePos();
        this.popup = useService("popup");
    }
    get order() {
        return this.pos.get_order();
    }
}

export class AxsDiscountButton extends AxsButton {
    static template = "axs_pos_suite.DiscountButton";
    async click() {
        const choice = await this.popup.add(SelectionPopup, {
            title: _t("Order discount"),
            list: [
                { id: 1, label: _t("Percentage of the order"), item: "percent" },
                { id: 2, label: _t("Fixed amount"), item: "fixed" },
            ],
        });
        if (!choice.confirmed) {
            return;
        }
        const kind = choice.payload;
        const { confirmed, payload } = await this.popup.add(NumberPopup, {
            title: kind === "percent" ? _t("Discount (%)") : _t("Discount amount"),
            subtitle:
                kind === "percent"
                    ? _t("Up to %s", `${this.pos.config.axs_discount_max_percent || 100}%`)
                    : _t("Order total %s", this.env.utils.formatCurrency(this.pos.axsDiscountableTotal(this.order))),
            startingValue: "",
            isInputSelected: true,
        });
        if (confirmed && payload !== "") {
            await this.pos.axsApplyDiscount(this.order, kind, parseFloat(payload));
        }
    }
}

export class AxsCouponButton extends AxsButton {
    static template = "axs_pos_suite.CouponButton";
    async click() {
        const { confirmed, payload } = await this.popup.add(TextInputPopup, {
            title: _t("Gift coupon"),
            placeholder: _t("Type or scan the coupon code"),
        });
        if (confirmed && payload && payload.trim()) {
            await this.pos.axsApplyCoupon(this.order, payload.trim());
        }
    }
}

export class AxsBagButton extends AxsButton {
    static template = "axs_pos_suite.BagButton";
    async click() {
        const bags = (this.pos.config.axs_bag_product_ids || [])
            .map((id) => this.pos.db.get_product_by_id(id))
            .filter(Boolean);
        let product = bags[0];
        if (bags.length > 1) {
            const choice = await this.popup.add(SelectionPopup, {
                title: _t("Choose a bag"),
                list: bags.map((bag) => ({
                    id: bag.id,
                    label: `${bag.display_name}  ${this.env.utils.formatCurrency(bag.get_price(this.order.pricelist, 1))}`,
                    item: bag,
                })),
            });
            product = choice.confirmed ? choice.payload : null;
        }
        if (!product) {
            return;
        }
        const { confirmed, payload } = await this.popup.add(NumberPopup, {
            title: _t("Number of bags"),
            startingValue: 1,
            isInputSelected: true,
        });
        const qty = parseFloat(payload || "0");
        if (confirmed && qty > 0) {
            await this.order.add_product(product, { quantity: qty, merge: false });
        }
    }
}

export class AxsQuotationButton extends AxsButton {
    static template = "axs_pos_suite.QuotationButton";
    async click() {
        const { confirmed } = await this.popup.add(ConfirmPopup, {
            title: this.pos.config.axs_quotation_confirm ? _t("Create a sales order") : _t("Create a quotation"),
            body: _t(
                "The order is saved in Sales for %s and removed from the point of sale. Nothing is paid now.",
                this.order.get_partner()?.name || _t("the customer")
            ),
        });
        if (confirmed) {
            await this.pos.axsCreateQuotation(this.order);
        }
    }
}

ProductScreen.addControlButton({
    component: AxsDiscountButton,
    condition: function () {
        return this.pos.config.axs_discount && this.pos.config.axs_discount_product_id;
    },
});
ProductScreen.addControlButton({
    component: AxsCouponButton,
    condition: function () {
        return this.pos.config.axs_coupon && this.pos.config.axs_coupon_product_id;
    },
});
ProductScreen.addControlButton({
    component: AxsBagButton,
    condition: function () {
        return this.pos.config.axs_bag && this.pos.config.axs_bag_product_ids?.length;
    },
});
ProductScreen.addControlButton({
    component: AxsQuotationButton,
    condition: function () {
        return this.pos.config.axs_quotation;
    },
});

patch(ProductScreen.prototype, {
    async _barcodeProductAction(code) {
        if (await this.pos.axsHandleScan(code.base_code || code.code)) {
            return;
        }
        return super._barcodeProductAction(...arguments);
    },
});

ProductCard.props = { ...ProductCard.props, axsStock: { type: Object, optional: true } };

patch(TicketScreen.prototype, {
    async axsReorder(order) {
        const { confirmed, payload } = await this.popup.add(NumberPopup, {
            title: _t("Reorder"),
            subtitle: _t("Quantity of each product, as a multiple of the original order"),
            startingValue: 1,
            isInputSelected: true,
        });
        const factor = parseFloat(payload || "0");
        if (confirmed && factor > 0) {
            await this.pos.axsReorder(order, factor);
        }
    },
    axsCanReorder(order) {
        return this.pos.config.axs_reorder && order && this.pos.axsReorderableLines(order).length > 0;
    },
});
