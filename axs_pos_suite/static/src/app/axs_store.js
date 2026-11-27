/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosStore } from "@point_of_sale/app/store/pos_store";
import { ErrorPopup } from "@point_of_sale/app/errors/popups/error_popup";

const RETURN_PREFIX = "RET";

patch(PosStore.prototype, {
    async after_load_server_data() {
        this.axsStock = {};
        this.axsStockLoaded = false;
        const res = await super.after_load_server_data(...arguments);
        if (this.config.axs_stock) {
            await this.axsRefreshStock();
        }
        return res;
    },

    // ------------------------------------------------------------------ helpers
    axsProduct(field) {
        const value = this.config[field];
        return value ? this.db.get_product_by_id(value[0]) : undefined;
    },
    axsIsDiscountLine(line) {
        const product = this.config.axs_discount_product_id;
        return Boolean(product) && line.get_product().id === product[0] && !line.axs_coupon_code;
    },
    axsDiscountableLines(order) {
        const tip = this.config.tip_product_id?.[0];
        const coupon = this.config.axs_coupon_product_id?.[0];
        return [...order.get_orderlines()]
            .filter(
                (line) =>
                    !this.axsIsDiscountLine(line) &&
                    !line.axs_coupon_code &&
                    line.get_product().id !== tip &&
                    line.get_product().id !== coupon
            );
    },
    axsDiscountableTotal(order) {
        return this.axsDiscountableLines(order).reduce(
            (sum, line) => sum + line.get_all_prices().priceWithTax,
            0
        );
    },
    axsAlert(title, body) {
        this.env.services.popup.add(ErrorPopup, { title, body });
    },

    // ------------------------------------------------------------------ discounts and coupons
    /** Discount lines worth ``percent`` % of the discountable lines, one per tax group. */
    async axsAddReductionLines(order, { product, percent, fixedAmount = null, couponCode = false, label = false }) {
        const groups = {};
        for (const line of this.axsDiscountableLines(order)) {
            const key = order._get_tax_group_key(line);
            (groups[key] ||= []).push(line);
        }
        const added = [];
        for (const [taxKey, groupLines] of Object.entries(groups)) {
            const taxIds = taxKey.split(",").filter(Boolean).map(Number);
            const base = order.calculate_base_amount(taxIds, groupLines);
            const price = (-percent / 100) * base;
            if (price < 0) {
                await order.add_product(product, {
                    price,
                    lst_price: price,
                    tax_ids: taxIds,
                    merge: false,
                    description: label || undefined,
                    extras: {
                        price_type: "automatic",
                        ...(couponCode ? { axs_coupon_code: couponCode } : {}),
                    },
                });
                added.push(order.get_last_orderline());
            }
        }
        if (fixedAmount !== null && added.length) {
            const given = -added.reduce((sum, line) => sum + line.get_all_prices().priceWithTax, 0);
            const diff = fixedAmount - given;
            if (Math.abs(diff) >= 0.0001) {
                const last = added.at(-1);
                const withTax = last.get_all_prices().priceWithTax;
                const ratio = withTax ? last.get_unit_price() / withTax : 1;
                last.set_unit_price(last.get_unit_price() - diff * ratio);
            }
        }
        return added;
    },
    async axsApplyDiscount(order, kind, value) {
        const product = this.axsProduct("axs_discount_product_id");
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
        [...order.get_orderlines()]
            .filter((line) => this.axsIsDiscountLine(line))
            .forEach((line) => order.removeOrderline(line));
        await this.axsAddReductionLines(order, {
            product,
            percent,
            fixedAmount: kind === "fixed" ? value : null,
            label: kind === "percent" ? `${value}%` : false,
        });
        return true;
    },
    async axsApplyCoupon(order, code) {
        const total = this.axsDiscountableTotal(order);
        if (total <= 0) {
            this.axsAlert(_t("Empty order"), _t("Add products before applying a coupon."));
            return false;
        }
        const result = await this.orm.call("axs.pos.coupon", "axs_check_for_pos", [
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
        if ([...order.get_orderlines()].some((line) => line.axs_coupon_code === coupon.code)) {
            this.axsAlert(_t("Coupon already applied"), _t("This coupon is already on the order."));
            return false;
        }
        const product = this.axsProduct("axs_coupon_product_id");
        const value = coupon.kind === "percent" ? coupon.value : Math.min(coupon.value, total);
        const percent = coupon.kind === "percent" ? value : (value / total) * 100;
        await this.axsAddReductionLines(order, {
            product,
            percent,
            fixedAmount: coupon.kind === "fixed" ? value : null,
            couponCode: coupon.code,
            label: coupon.code,
        });
        this.env.services.notification.add(_t("Coupon %s applied.", coupon.code), { type: "success" });
        return true;
    },

    // ------------------------------------------------------------------ stock
    async axsRefreshStock() {
        if (!this.config.axs_stock) {
            return;
        }
        try {
            const levels = await this.orm.call("pos.config", "axs_stock_levels", [[this.config.id]]);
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
    axsQtyInOrders(product, order) {
        return [...order.get_orderlines()]
            .filter((line) => line.get_product().id === product.id)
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
    axsStockProblems(order) {
        if (!this.config.axs_stock || !this.config.axs_stock_deny) {
            return [];
        }
        const byProduct = new Map();
        for (const line of [...order.get_orderlines()]) {
            const product = line.get_product();
            if (this.axsStockOf(product) !== null) {
                byProduct.set(product, (byProduct.get(product) || 0) + line.get_quantity());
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
    /** Called after a product is added: undo the addition when it goes beyond the stock shown. */
    axsCheckAddedStock(order, product, added) {
        if (!this.config.axs_stock || !this.config.axs_stock_deny || !(added > 0)) {
            return true;
        }
        const stock = this.axsStockOf(product);
        if (stock === null || this.axsQtyInOrders(product, order) <= stock + 1e-9) {
            return true;
        }
        const line = [...order.get_orderlines()]
            .filter((l) => l.get_product().id === product.id)
            .at(-1);
        if (line) {
            if (line.get_quantity() - added > 1e-9) {
                line.set_quantity(line.get_quantity() - added);
            } else {
                order.removeOrderline(line);
            }
        }
        this.axsAlert(
            _t("Out of stock"),
            _t("%(product)s: only %(stock)s in stock.", {
                product: product.display_name,
                stock: this.env.utils.formatProductQty(Math.max(stock, 0)),
            })
        );
        return false;
    },
    async _flush_orders() {
        const res = await super._flush_orders(...arguments);
        if (this.config.axs_stock) {
            clearTimeout(this.axsStockTimer);
            this.axsStockTimer = setTimeout(() => this.axsRefreshStock(), 500);
        }
        return res;
    },

    // ------------------------------------------------------------------ reorder, returns, quotations
    axsReorderableLines(order) {
        const special = [
            this.config.axs_discount_product_id?.[0],
            this.config.axs_coupon_product_id?.[0],
            this.config.tip_product_id?.[0],
        ];
        return [...order.get_orderlines()]
            .filter(
                (line) =>
                    line.get_quantity() > 0 &&
                    !line.comboParent &&
                    !line.axs_coupon_code &&
                    !special.includes(line.get_product().id)
            );
    },
    async axsReorder(source, factor = 1) {
        const lines = this.axsReorderableLines(source);
        const skipped = [];
        const order = this.add_new_order();
        if (source.get_partner()) {
            order.set_partner(source.get_partner());
        }
        for (const line of lines) {
            const product = this.db.get_product_by_id(line.get_product().id);
            if (!product || !product.available_in_pos || product.type === "combo") {
                skipped.push(line.get_product().display_name);
                continue;
            }
            const qty = line.get_quantity() * factor;
            await order.add_product(product, {
                quantity: qty,
                merge: false,
                attribute_value_ids: line.attribute_value_ids || [],
            });
            const newLine = order.get_last_orderline();
            if (newLine && line.get_customer_note()) {
                newLine.set_customer_note(line.get_customer_note());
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
    async axsHandleScan(code) {
        if (!code) {
            return false;
        }
        if (this.config.axs_return_scan && code.startsWith(RETURN_PREFIX) && code.length > RETURN_PREFIX.length) {
            this.axsOpenReturn(code.slice(RETURN_PREFIX.length));
            return true;
        }
        if (this.config.axs_coupon && !this.db.get_product_by_barcode(code)) {
            const order = this.get_order();
            const result = await this.orm.call("axs.pos.coupon", "axs_check_for_pos", [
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
    axsOpenReturn(reference) {
        this.showScreen("TicketScreen", {
            ui: { filter: "SYNCED", searchDetails: { fieldName: "RECEIPT_NUMBER", searchTerm: reference } },
        });
    },
    async axsCreateQuotation(order) {
        const partner = order.get_partner();
        if (!partner) {
            this.axsAlert(_t("Customer needed"), _t("Select a customer before creating a quotation."));
            return false;
        }
        const lines = [...order.get_orderlines()]
            .filter((line) => !line.comboParent)
            .map((line) => ({
                product_id: line.get_product().id,
                qty: line.get_quantity(),
                price_unit: line.get_unit_price(),
                discount: line.get_discount(),
                note: line.get_customer_note() || "",
            }));
        if (!lines.length) {
            this.axsAlert(_t("Empty order"), _t("Add products before creating a quotation."));
            return false;
        }
        const result = await this.orm.call("pos.config", "axs_create_sale_order", [
            [this.config.id],
            { partner_id: partner.id, pricelist_id: order.pricelist?.id || false, note: "", lines },
        ]);
        this.removeOrder(order, false);
        this.add_new_order();
        this.env.services.notification.add(
            result.state === "draft"
                ? _t("Quotation %s created for %s.", result.name, partner.name)
                : _t("Sales order %s created for %s.", result.name, partner.name),
            { type: "success" }
        );
        return result;
    },
});
