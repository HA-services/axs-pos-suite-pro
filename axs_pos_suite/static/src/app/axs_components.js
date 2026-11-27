/** @odoo-module */
import PosComponent from "point_of_sale.PosComponent";
import ProductScreen from "point_of_sale.ProductScreen";
import TicketScreen from "point_of_sale.TicketScreen";
import Registries from "point_of_sale.Registries";
import { sprintf } from "@web/core/utils/strings";

class AxsButton extends PosComponent {
    get order() {
        return this.env.pos.get_order();
    }
}

class AxsDiscountButton extends AxsButton {
    async onClick() {
        const _t = this.env._t;
        const choice = await this.showPopup("SelectionPopup", {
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
        const { confirmed, payload } = await this.showPopup("NumberPopup", {
            title: kind === "percent" ? _t("Discount (%)") : _t("Discount amount"),
            startingValue: "",
            isInputSelected: true,
        });
        if (confirmed && payload !== "") {
            this.env.pos.axsApplyDiscount(this.order, kind, parseFloat(payload));
        }
    }
}
AxsDiscountButton.template = "axs_pos_suite.DiscountButton";
Registries.Component.add(AxsDiscountButton);

class AxsCouponButton extends AxsButton {
    async onClick() {
        const _t = this.env._t;
        const { confirmed, payload } = await this.showPopup("TextInputPopup", {
            title: _t("Gift coupon"),
            placeholder: _t("Type or scan the coupon code"),
        });
        if (confirmed && payload && payload.trim()) {
            await this.env.pos.axsApplyCoupon(this.order, payload.trim());
        }
    }
}
AxsCouponButton.template = "axs_pos_suite.CouponButton";
Registries.Component.add(AxsCouponButton);

class AxsBagButton extends AxsButton {
    async onClick() {
        const _t = this.env._t;
        const pos = this.env.pos;
        const bags = (pos.config.axs_bag_product_ids || []).map((id) => pos.db.get_product_by_id(id)).filter(Boolean);
        let product = bags[0];
        if (bags.length > 1) {
            const choice = await this.showPopup("SelectionPopup", {
                title: _t("Choose a bag"),
                list: bags.map((bag) => ({
                    id: bag.id,
                    label: `${bag.display_name}  ${pos.format_currency(bag.get_price(this.order.pricelist, 1))}`,
                    item: bag,
                })),
            });
            product = choice.confirmed ? choice.payload : null;
        }
        if (!product) {
            return;
        }
        const { confirmed, payload } = await this.showPopup("NumberPopup", {
            title: _t("Number of bags"),
            startingValue: 1,
            isInputSelected: true,
        });
        const qty = parseFloat(payload || "0");
        if (confirmed && qty > 0) {
            this.order.add_product(product, { quantity: qty, merge: false });
        }
    }
}
AxsBagButton.template = "axs_pos_suite.BagButton";
Registries.Component.add(AxsBagButton);

class AxsQuotationButton extends AxsButton {
    async onClick() {
        const _t = this.env._t;
        const partner = this.order.get_partner();
        const { confirmed } = await this.showPopup("ConfirmPopup", {
            title: this.env.pos.config.axs_quotation_confirm ? _t("Create a sales order") : _t("Create a quotation"),
            body: sprintf(
                _t("The order is saved in Sales for %s and removed from the point of sale. Nothing is paid now."),
                partner ? partner.name : _t("the customer")
            ),
        });
        if (confirmed) {
            await this.env.pos.axsCreateQuotation(this.order);
        }
    }
}
AxsQuotationButton.template = "axs_pos_suite.QuotationButton";
Registries.Component.add(AxsQuotationButton);

ProductScreen.addControlButton({
    component: AxsDiscountButton,
    condition: function () {
        return this.env.pos.config.axs_discount && this.env.pos.config.axs_discount_product_id;
    },
});
ProductScreen.addControlButton({
    component: AxsCouponButton,
    condition: function () {
        return this.env.pos.config.axs_coupon && this.env.pos.config.axs_coupon_product_id;
    },
});
ProductScreen.addControlButton({
    component: AxsBagButton,
    condition: function () {
        return this.env.pos.config.axs_bag && (this.env.pos.config.axs_bag_product_ids || []).length;
    },
});
ProductScreen.addControlButton({
    component: AxsQuotationButton,
    condition: function () {
        return this.env.pos.config.axs_quotation;
    },
});

const AxsProductScreen = (ProductScreen) =>
    class extends ProductScreen {
        async _barcodeProductAction(code) {
            if (await this.env.pos.axsHandleScan(code.base_code || code.code)) {
                return;
            }
            return super._barcodeProductAction(...arguments);
        }
        async _onClickPay() {
            const problems = this.env.pos.axsStockProblems(this.env.pos.get_order());
            if (problems.length) {
                this.env.pos.axsAlert(this.env._t("Not enough stock"), problems.join("\n"));
                return;
            }
            return super._onClickPay(...arguments);
        }
    };
Registries.Component.extend(ProductScreen, AxsProductScreen);

const AxsTicketScreen = (TicketScreen) =>
    class extends TicketScreen {
        async axsReorder(order) {
            const { confirmed, payload } = await this.showPopup("NumberPopup", {
                title: this.env._t("Reorder"),
                startingValue: 1,
                isInputSelected: true,
            });
            const factor = parseFloat(payload || "0");
            if (confirmed && factor > 0) {
                this.env.pos.axsReorder(order, factor);
            }
        }
        axsCanReorder(order) {
            return this.env.pos.config.axs_reorder && order && this.env.pos.axsReorderableLines(order).length > 0;
        }
    };
Registries.Component.extend(TicketScreen, AxsTicketScreen);
