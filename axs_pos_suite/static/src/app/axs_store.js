/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { PosStore } from "@point_of_sale/app/services/pos_store";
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
        return order.getOrderlines().filter(
            (line) =>
                !this.axsIsDiscountLine(line) &&
                !this.axsIsCouponLine(line) &&
                line.product_id?.id !== tip &&
                line.isDiscountable() &&
                line.product_id?.id !== this.config.axs_coupon_product_id?.id
        );
    },
    axsDiscountableTotal(order) {
        return this.axsDiscountableLines(order).reduce(
            (sum, line) => sum + line.priceIncl,
            0
        );
    },
    axsAlert(title, body) {
        this.dialog.add(AlertDialog, { title, body });
    },

    // ------------------------------------------------------------------ discounts and coupons
    /** Add reduction lines (one per tax group) of ``kind`` 'percent' or 'fixed' with the tax helpers. */
    async axsAddReductionLines(order, { product, kind, value, couponCode = false, label = false }) {
        const lines = this.axsDiscountableLines(order);
        const baseLines = lines.map((line) =>
            accountTaxHelpers.prepare_base_line_for_taxes_computation(
                line,
                line.prepareBaseLineForTaxesComputationExtraValues()
            )
        );
        accountTaxHelpers.add_tax_details_in_base_lines(baseLines, order.company_id);
        accountTaxHelpers.round_base_lines_tax_details(baseLines, order.company_id);
        const reductionLines = accountTaxHelpers.prepare_global_discount_lines(
            baseLines,
            order.company_id,
            kind,
            value,
            {
                computation_key: couponCode ? `axs_coupon_${couponCode}` : "axs_discount",
                grouping_function: () => ({
                    grouping_key: { product_id: product },
                    raw_grouping_key: { product_id: product.id },
                }),
            }
        );
        const added = [];
        for (const baseLine of reductionLines) {
            const extra = accountTaxHelpers.export_base_line_extra_tax_data(baseLine);
            const line = await this.addLineToOrder(
                {
                    product_id: baseLine.product_id,
                    product_tmpl_id: baseLine.product_id.product_tmpl_id,
                    price_unit: baseLine.price_unit,
                    qty: baseLine.quantity,
                    tax_ids: [["link", ...baseLine.tax_ids]],
                    extra_tax_data: extra,
                    ...(couponCode ? { axs_coupon_code: couponCode } : {}),
                },
                order,
                { force: true, merge: false },
                false
            );
            if (line) {
                if (label) {
                    line.full_product_name = label;
                }
                added.push(line);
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
        order.getOrderlines().filter((line) => this.axsIsDiscountLine(line)).forEach((line) => line.delete());
        await this.axsAddReductionLines(order, {
            product,
            kind,
            value,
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
            order.getPartner()?.id || false,
            total,
        ]);
        if (!result.ok) {
            this.axsAlert(_t("Coupon not applied"), result.message);
            return false;
        }
        const coupon = result.coupon;
        if (order.getOrderlines().some((line) => line.axs_coupon_code === coupon.code)) {
            this.axsAlert(_t("Coupon already applied"), _t("This coupon is already on the order."));
            return false;
        }
        const product = this.config.axs_coupon_product_id;
        const value = coupon.kind === "percent" ? coupon.value : Math.min(coupon.value, total);
        const percent = coupon.kind === "percent" ? value : (value / total) * 100;
        void percent;
        await this.axsAddReductionLines(order, {
            product,
            kind: coupon.kind,
            value,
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
            this.axsStockTemplates = Object.fromEntries(
                Object.entries(levels.templates || {}).map(([id, qty]) => [Number(id), qty])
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
            .getOrderlines()
            .filter((line) => line.product_id?.id === product.id)
            .reduce((sum, line) => sum + line.getQuantity(), 0);
    },
    /** Badge of a product card: the card shows a product template, its stock is the sum of its variants. */
    axsStockBadge(template) {
        if (!this.config.axs_stock || !this.axsStockLoaded || !template) {
            return null;
        }
        const qty = this.axsStockTemplates?.[template.id];
        if (qty === undefined) {
            return null;
        }
        const order = this.getOrder();
        const inOrder = order
            ? order
                  .getOrderlines()
                  .filter((line) => line.product_id?.product_tmpl_id?.id === template.id)
                  .reduce((sum, line) => sum + line.getQuantity(), 0)
            : 0;
        const left = qty - inOrder;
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
        for (const line of order.getOrderlines()) {
            if (line.product_id && this.axsStockOf(line.product_id) !== null) {
                byProduct.set(line.product_id, (byProduct.get(line.product_id) || 0) + line.getQuantity());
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
                if (line.getQuantity() - added > 1e-9) {
                    line.setQuantity(line.getQuantity() - added);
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
        const order = this.getOrder();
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
            .getOrderlines()
            .filter(
                (line) =>
                    line.product_id &&
                    line.getQuantity() > 0 &&
                    !line.combo_parent_id &&
                    !line.axs_coupon_code &&
                    !special.includes(line.product_id.id)
            );
    },
    /** Copy the lines of ``source`` into a new order, quantities multiplied by ``factor``. */
    async axsReorder(source, factor = 1) {
        const lines = this.axsReorderableLines(source);
        const skipped = [];
        const order = this.addNewOrder();
        if (source.getPartner()) {
            order.setPartner(source.getPartner());
        }
        for (const line of lines) {
            const product = line.product_id;
            if (!product.product_tmpl_id?.available_in_pos || product.product_tmpl_id?.combo_ids?.length) {
                skipped.push(product.display_name);
                continue;
            }
            const newLine = await this.addLineToOrder(
                {
                    product_id: product,
                    product_tmpl_id: product.product_tmpl_id,
                    qty: line.getQuantity() * factor,
                    attribute_value_ids: line.attribute_value_ids?.map((a) => ["link", a]) || [],
                },
                order,
                { merge: false },
                false
            );
            if (newLine && line.customer_note) {
                newLine.setCustomerNote(line.customer_note);
            }
        }
        this.navigate("ProductScreen", { orderUuid: order.uuid });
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
            const order = this.getOrder();
            const result = await this.data.call("axs.pos.coupon", "axs_check_for_pos", [
                code,
                this.config.id,
                order?.getPartner()?.id || false,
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
        this.navigate("TicketScreen", {
            stateOverride: {
                filter: "SYNCED",
                search: { fieldName: "RECEIPT_NUMBER", searchTerm: this.axsReturnSearchTerm(reference) },
            },
        });
    },
    axsReceiptCode(order) {
        const ref = order.pos_reference || order.name || "";
        return ref ? RETURN_PREFIX + ref : "";
    },
    /** Save the current order as a sales quotation and start a new order. */
    async axsCreateQuotation(order) {
        const partner = order.getPartner();
        if (!partner) {
            this.axsAlert(_t("Customer needed"), _t("Select a customer before creating a quotation."));
            return false;
        }
        const lines = order
            .getOrderlines()
            .filter((line) => line.product_id && !line.combo_parent_id)
            .map((line) => ({
                product_id: line.product_id.id,
                qty: line.getQuantity(),
                price_unit: line.price_unit,
                discount: line.getDiscount(),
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
                note: order.general_customer_note || "",
                lines,
            },
        ]);
        this.removeOrder(order, false);
        this.addNewOrder();
        this.notification.add(
            result.state === "draft"
                ? _t("Quotation %s created for %s.", result.name, partner.name)
                : _t("Sales order %s created for %s.", result.name, partner.name),
            { type: "success" }
        );
        return result;
    },
});
