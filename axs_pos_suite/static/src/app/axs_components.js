/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { ControlButtons } from "@point_of_sale/app/screens/product_screen/control_buttons/control_buttons";
import { ProductScreen } from "@point_of_sale/app/screens/product_screen/product_screen";
import { ProductCard } from "@point_of_sale/app/components/product_card/product_card";
import { TicketScreen } from "@point_of_sale/app/screens/ticket_screen/ticket_screen";
import { NumberPopup } from "@point_of_sale/app/components/popups/number_popup/number_popup";
import { SelectionPopup } from "@point_of_sale/app/components/popups/selection_popup/selection_popup";
import { TextInputPopup } from "@point_of_sale/app/components/popups/text_input_popup/text_input_popup";
import { makeAwaitable, ask } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { usePos } from "@point_of_sale/app/hooks/pos_hook";

patch(ControlButtons.prototype, {
    async axsClickBag() {
        const order = this.pos.getOrder();
        const bags = this.pos.config.axs_bag_product_ids || [];
        let product = bags[0];
        if (bags.length > 1) {
            product = await makeAwaitable(this.dialog, SelectionPopup, {
                title: _t("Choose a bag"),
                list: bags.map((bag) => ({
                    id: bag.id,
                    label: `${bag.display_name}  ${this.pos.formatCurrency(bag.lst_price)}`,
                    item: bag,
                })),
            });
        }
        if (!product) {
            return;
        }
        const qty = await makeAwaitable(this.dialog, NumberPopup, {
            title: _t("Number of bags"),
            startingValue: 1,
            isValid: (value) => Number(value) > 0,
        });
        if (qty && Number(qty) > 0) {
            await this.pos.addLineToCurrentOrder(
                { product_id: product, product_tmpl_id: product.product_tmpl_id, qty: Number(qty) },
                {},
                false
            );
        }
    },
    async axsClickDiscount() {
        const order = this.pos.getOrder();
        const kind = await makeAwaitable(this.dialog, SelectionPopup, {
            title: _t("Order discount"),
            list: [
                { id: 1, label: _t("Percentage of the order"), item: "percent" },
                { id: 2, label: _t("Fixed amount"), item: "fixed" },
            ],
        });
        if (!kind) {
            return;
        }
        const value = await makeAwaitable(this.dialog, NumberPopup, {
            title: kind === "percent" ? _t("Discount (%)") : _t("Discount amount"),
            subtitle:
                kind === "percent"
                    ? _t("Up to %s", `${this.pos.config.axs_discount_max_percent || 100}%`)
                    : _t("Order total %s", this.pos.formatCurrency(this.pos.axsDiscountableTotal(order))),
            startingValue: "",
        });
        if (value !== undefined && value !== null && value !== "") {
            await this.pos.axsApplyDiscount(order, kind, this.pos.parseValidFloat(value.toString()));
        }
    },
    async axsClickCoupon() {
        const code = await makeAwaitable(this.dialog, TextInputPopup, {
            title: _t("Gift coupon"),
            placeholder: _t("Type or scan the coupon code"),
        });
        if (code && code.trim()) {
            await this.pos.axsApplyCoupon(this.pos.getOrder(), code.trim());
        }
    },
    async axsClickQuotation() {
        const order = this.pos.getOrder();
        const confirmed = await ask(this.dialog, {
            title: this.pos.config.axs_quotation_confirm ? _t("Create a sales order") : _t("Create a quotation"),
            body: _t(
                "The order is saved in Sales for %s and removed from the point of sale. Nothing is paid now.",
                order.getPartner()?.name || _t("the customer")
            ),
        });
        if (confirmed) {
            await this.pos.axsCreateQuotation(order);
        }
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

patch(ProductCard.prototype, {
    setup() {
        super.setup(...arguments);
        this.axsPos = usePos();
    },
});

patch(TicketScreen.prototype, {
    async axsReorder(order) {
        const factor = await makeAwaitable(this.dialog, NumberPopup, {
            title: _t("Reorder"),
            subtitle: _t("Quantity of each product, as a multiple of the original order"),
            startingValue: 1,
            isValid: (value) => Number(value) > 0,
        });
        if (factor && Number(factor) > 0) {
            await this.pos.axsReorder(order, Number(factor));
        }
    },
    axsCanReorder(order) {
        return this.pos.config.axs_reorder && order && this.pos.axsReorderableLines(order).length > 0;
    },
});
