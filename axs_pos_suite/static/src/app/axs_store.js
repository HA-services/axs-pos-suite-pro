/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { PosStore } from "@point_of_sale/app/store/pos_store";
import { accountTaxHelpers } from "@account/helpers/account_tax";

const RETURN_PREFIX = "RET";

patch(PosStore.prototype, {
    async afterProcessServerData() {
        this.axsStock = {};
        this.axsStockLoaded = false;
        const res = await super.afterProcessServerData(...arguments);
        if (this.config.axs_stock) {
            await this.axsRefreshStock();
        }
        return res;
    },

    // ------------------------------------------------------------------ helpers
    axsIsDiscountLine(line) {
        return line.product_id?.id === this.config.axs_discount_product_id?.id && !line.axs_coupon_code;
    },
    axsIsCouponLine(line) {
        return Boolean(line.axs_coupon_code);
    },
    /** Lines a discount or a coupon is calculated on: everything but tips, discounts and coupons. */
    axsDiscountableLines(order) {
        const tip = this.config.tip_product_id?.id;
        return order.get_orderlines().filter(
            (line) =>
                !this.axsIsDiscountLine(line) &&
                !this.axsIsCouponLine(line) &&
                line.product_id?.id !== tip &&
                line.product_id?.id !== this.config.axs_coupon_product_id?.id
        );
    },
    axsDiscountableTotal(order) {
        return this.axsDiscountableLines(order).reduce(
            (sum, line) => sum + line.get_all_prices().priceWithTax,
            0
        );
    },
    axsAlert(title, body) {
        this.dialog.add(AlertDialog, { title, body });
    },

    // ------------------------------------------------------------------ discounts and coupons
    /**
     * Add discount lines worth ``percent`` % of the discountable lines, one line per tax group,
     * then make the total match ``fixedAmount`` exactly when a fixed amount was asked.
     */
    async axsAddReductionLines(order, { product, percent, fixedAmount = null, couponCode = false, label = false }) {
        const lines = this.axsDiscountableLines(order);
        const groups = {};
        for (const line of lines) {
            const key = order._get_tax_group_key(line);
            (groups[key] ||= []).push(line);
        }
        const added = [];
        for (const [taxKey, groupLines] of Object.entries(groups)) {
            const taxIds = taxKey.split(",").filter(Boolean).map(Number);
            const base = order.calculate_base_amount(groupLines);
            const taxes = taxIds
                .map((id) => this.models["account.tax"].get(id))
                .filter((tax) => tax && accountTaxHelpers.can_be_discounted(tax));
            const price = (-percent / 100) * base;
            if (price < 0) {
                const line = await this.addLineToOrder(
                    {
                        product_id: product,
                        price_unit: price,
                        qty: 1,
                        tax_ids: [["link", ...taxes]],
                        ...(label ? { full_product_name: label } : {}),
                        ...(couponCode ? { axs_coupon_code: couponCode } : {}),
                    },
                    order,
                    { merge: false },
                    false
                );
                if (line) {
                    if (label) {
                        line.full_product_name = label;
                    }
                    added.push(line);
                }
            }
        }
        if (fixedAmount !== null && added.length) {
            // rounding of the per-group lines can leave a cent: correct it on the last line
            const given = -added.reduce((sum, line) => sum + line.get_all_prices().priceWithTax, 0);
            const diff = fixedAmount - given;
            if (Math.abs(diff) >= 0.0001) {
                const last = added.at(-1);
                const withTax = last.get_all_prices().priceWithTax;
                const ratio = withTax ? last.price_unit / withTax : 1;
                last.set_unit_price(last.price_unit - diff * ratio);
            }
        }
        return added;
    },
    /** Apply an order discount of ``kind`` ('percent' or 'fixed') chosen by the cashier. */
    async axsApplyDiscount(order, kind, value) {
        const product = this.config.axs_discount_product_id;
        const total = this.axsDiscountableTotal(order);
        if (!product) {
            this.axsAlert(_t("No discount product"), _t("Choose a discount product in the POS Suite settings."));
            return false;
        }
        if (!(value > 0) || total <= 0) {
            this.axsAlert(_t("Nothing to discount"), _t("Add products and enter a value above zero."));
            return false;
        }
        const percent = kind === "percent" ? value : (value / total) * 100;
        const maxPercent = this.config.axs_discount_max_percent || 100;
        const maxAmount = this.config.axs_discount_max_amount || 0;
        if (percent > maxPercent + 1e-9) {
            this.axsAlert(
                _t("Discount too high"),
                _t("The highest discount allowed on this point of sale is %s.", `${maxPercent}%`)
            );
            return false;
        }
        if (kind === "fixed" && maxAmount && value > maxAmount + 1e-9) {
            this.axsAlert(
                _t("Discount too high"),
                _t("The highest discount amount allowed is %s.", this.env.utils.formatCurrency(maxAmount))
            );
            return false;
        }
        if (kind === "fixed" && value > total) {
            this.axsAlert(_t("Discount too high"), _t("The discount cannot exceed the order total."));
            return false;
        }
        order.get_orderlines().filter((line) => this.axsIsDiscountLine(line)).forEach((line) => line.delete());
        await this.axsAddReductionLines(order, {
            product,
            percent,
            fixedAmount: kind === "fixed" ? value : null,
            label: kind === "percent" ? `${product.display_name} (${value}%)` : product.display_name,
        });
        return true;
    },
    /** Check a coupon code on the server and apply it to the order. */
    async axsApplyCoupon(order, code) {
        const total = this.axsDiscountableTotal(order);
        if (total <= 0) {
            this.axsAlert(_t("Empty order"), _t("Add products before applying a coupon."));
            return false;
        }
        const result = await this.data.call("axs.pos.coupon", "axs_check_for_pos", [
            code,
            this.config.id,
            order.get_partner()?.id || false,
            total,
        ]);
        if (!result.ok) {
            this.axsAlert(_t("Coupon not applied"), result.message);
            return false;
        }
        const coupon = result.coupon;
        if (order.get_orderlines().some((line) => line.axs_coupon_code === coupon.code)) {
            this.axsAlert(_t("Coupon already applied"), _t("This coupon is already on the order."));
            return false;
        }
        const product = this.config.axs_coupon_product_id;
        const value = coupon.kind === "percent" ? coupon.value : Math.min(coupon.value, total);
        const percent = coupon.kind === "percent" ? value : (value / total) * 100;
        await this.axsAddReductionLines(order, {
            product,
            percent,
            fixedAmount: coupon.kind === "fixed" ? value : null,
            couponCode: coupon.code,
            label: `${product.display_name} ${coupon.code}`,
        });
        this.notification.add(_t("Coupon %s applied.", coupon.code), { type: "success" });
        return true;
    },

    // ------------------------------------------------------------------ stock
    async axsRefreshStock() {
        if (!this.config.axs_stock) {
            return;
        }
        try {
            const levels = await this.data.call("pos.config", "axs_stock_levels", [[this.config.id]]);
            this.axsStock = Object.fromEntries(
                Object.entries(levels.products || {}).map(([id, qty]) => [Number(id), qty])
            );
            this.axsStockLoaded = true;
        } catch {
            // offline: keep the last known quantities
        }
    },
    axsStockOf(product) {
        if (!this.config.axs_stock || !this.axsStockLoaded || !product) {
            return null;
        }
        const qty = this.axsStock[product.id];
        return qty === undefined ? null : qty;
    },
    /** Quantity of ``product`` in the open orders that are not synced yet. */
    axsQtyInOrders(product, order) {
        return order
            .get_orderlines()
            .filter((line) => line.product_id?.id === product.id)
            .reduce((sum, line) => sum + line.get_quantity(), 0);
    },
    axsStockBadge(product) {
        const qty = this.axsStockOf(product);
        if (qty === null) {
            return null;
        }
        const order = this.get_order();
        const left = qty - (order ? this.axsQtyInOrders(product, order) : 0);
        const level = left <= 0 ? "out" : left <= (this.config.axs_stock_low || 0) ? "low" : "ok";
        const rounded = Math.round(left * 1000) / 1000;
        return {
            qty: Number.isInteger(rounded) ? String(rounded) : this.env.utils.formatProductQty(rounded),
            level,
        };
    },
    /** Products of ``order`` asking for more than the stock shown, as text lines. */
    axsStockProblems(order) {
        if (!this.config.axs_stock || !this.config.axs_stock_deny) {
            return [];
        }
        const byProduct = new Map();
        for (const line of order.get_orderlines()) {
            if (line.product_id && this.axsStockOf(line.product_id) !== null) {
                byProduct.set(line.product_id, (byProduct.get(line.product_id) || 0) + line.get_quantity());
            }
        }
        const problems = [];
        for (const [product, qty] of byProduct) {
            const stock = this.axsStockOf(product);
            if (qty > 0 && qty > stock + 1e-9) {
                problems.push(
                    _t("%(product)s: %(qty)s asked, %(stock)s in stock", {
                        product: product.display_name,
                        qty: this.env.utils.formatProductQty(qty),
                        stock: this.env.utils.formatProductQty(Math.max(stock, 0)),
                    })
                );
            }
        }
        return problems;
    },
    async addLineToOrder(vals, order, opts = {}, configure = true) {
        const line = await super.addLineToOrder(...arguments);
        if (line && this.config.axs_stock && this.config.axs_stock_deny && !(vals.qty < 0)) {
            const product = line.product_id;
            const stock = this.axsStockOf(product);
            if (stock !== null && this.axsQtyInOrders(product, line.order_id || order) > stock + 1e-9) {
                const added = vals.qty || 1;
                if (line.get_quantity() - added > 1e-9) {
                    line.set_quantity(line.get_quantity() - added);
                } else {
                    line.delete();
                }
                this.axsAlert(
                    _t("Out of stock"),
                    _t("%(product)s: only %(stock)s in stock.", {
                        product: product.display_name,
                        stock: this.env.utils.formatProductQty(Math.max(stock, 0)),
                    })
                );
                return;
            }
        }
        return line;
    },
    async pay() {
        const order = this.get_order();
        const problems = order ? this.axsStockProblems(order) : [];
        if (problems.length) {
            this.axsAlert(_t("Not enough stock"), problems.join("\n"));
            return;
        }
        return super.pay(...arguments);
    },
    async syncAllOrders(options = {}) {
        const res = await super.syncAllOrders(...arguments);
        if (this.config.axs_stock) {
            clearTimeout(this.axsStockTimer);
            this.axsStockTimer = setTimeout(() => this.axsRefreshStock(), 500);
        }
        return res;
    },

    // ------------------------------------------------------------------ reorder, returns, quotations
    axsReorderableLines(order) {
        const special = [
            this.config.axs_discount_product_id?.id,
            this.config.axs_coupon_product_id?.id,
            this.config.tip_product_id?.id,
        ];
        return order
            .get_orderlines()
            .filter(
                (line) =>
                    line.product_id &&
                    line.get_quantity() > 0 &&
                    !line.combo_parent_id &&
                    !line.axs_coupon_code &&
                    !special.includes(line.product_id.id)
            );
    },
    /** Copy the lines of ``source`` into a new order, quantities multiplied by ``factor``. */
    async axsReorder(source, factor = 1) {
        const lines = this.axsReorderableLines(source);
        const skipped = [];
        const order = this.add_new_order();
        if (source.get_partner()) {
            order.set_partner(source.get_partner());
        }
        for (const line of lines) {
            const product = line.product_id;
            if (!product.available_in_pos || product.combo_ids?.length) {
                skipped.push(product.display_name);
                continue;
            }
            const newLine = await this.addLineToOrder(
                {
                    product_id: product,
                    qty: line.get_quantity() * factor,
                    attribute_value_ids: line.attribute_value_ids?.map((a) => ["link", a]) || [],
                },
                order,
                { merge: false },
                false
            );
            if (newLine && line.customer_note) {
                newLine.set_customer_note(line.customer_note);
            }
        }
        this.showScreen("ProductScreen");
        if (skipped.length) {
            this.axsAlert(
                _t("Some products were not copied"),
                _t("These products are no longer sold in this point of sale: %s", skipped.join(", "))
            );
        }
        return order;
    },
    /** Handle a scanned code: receipt barcodes open the order for a return, coupon codes are applied. */
    async axsHandleScan(code) {
        if (!code) {
            return false;
        }
        if (this.config.axs_return_scan && code.startsWith(RETURN_PREFIX) && code.length > RETURN_PREFIX.length) {
            this.axsOpenReturn(code.slice(RETURN_PREFIX.length));
            return true;
        }
        if (this.config.axs_coupon && !this.models["product.product"].getBy("barcode", code)) {
            const order = this.get_order();
            const result = await this.data.call("axs.pos.coupon", "axs_check_for_pos", [
                code,
                this.config.id,
                order?.get_partner()?.id || false,
                order ? this.axsDiscountableTotal(order) : 0,
            ]);
            if (result.ok || !/^No coupon found/.test(result.message || "")) {
                if (result.ok) {
                    await this.axsApplyCoupon(order, code);
                } else {
                    this.axsAlert(_t("Coupon not applied"), result.message);
                }
                return true;
            }
        }
        return false;
    },
    axsReturnSearchTerm(reference) {
        return reference;
    },
    axsOpenReturn(reference) {
        this.showScreen("TicketScreen", {
            stateOverride: {
                filter: "SYNCED",
                search: { fieldName: "RECEIPT_NUMBER", searchTerm: this.axsReturnSearchTerm(reference) },
            },
        });
    },
    axsReceiptCode(order) {
        const ref = (order.pos_reference || order.name || "").replace(/^Order /, "");
        return ref ? RETURN_PREFIX + ref : "";
    },
    /** Save the current order as a sales quotation and start a new order. */
    async axsCreateQuotation(order) {
        const partner = order.get_partner();
        if (!partner) {
            this.axsAlert(_t("Customer needed"), _t("Select a customer before creating a quotation."));
            return false;
        }
        const lines = order
            .get_orderlines()
            .filter((line) => line.product_id && !line.combo_parent_id)
            .map((line) => ({
                product_id: line.product_id.id,
                qty: line.get_quantity(),
                price_unit: line.get_unit_price(),
                discount: line.get_discount(),
                note: line.customer_note || "",
            }));
        if (!lines.length) {
            this.axsAlert(_t("Empty order"), _t("Add products before creating a quotation."));
            return false;
        }
        const result = await this.data.call("pos.config", "axs_create_sale_order", [
            [this.config.id],
            {
                partner_id: partner.id,
                pricelist_id: order.pricelist_id?.id || false,
                note: order.general_note || "",
                lines,
            },
        ]);
        this.removeOrder(order, false);
        this.add_new_order();
        this.notification.add(
            result.state === "draft"
                ? _t("Quotation %s created for %s.", result.name, partner.name)
                : _t("Sales order %s created for %s.", result.name, partner.name),
            { type: "success" }
        );
        return result;
    },
});
