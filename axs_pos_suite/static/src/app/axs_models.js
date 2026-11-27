/** @odoo-module */
import { PosGlobalState, Order, Orderline } from "point_of_sale.models";
import Registries from "point_of_sale.Registries";
import { Gui } from "point_of_sale.Gui";
import { sprintf } from "@web/core/utils/strings";
import { code128DataUri } from "@axs_pos_suite/code128";
import core from "web.core";

const _t = core._t;
const RETURN_PREFIX = "RET";
const lines = (order) => [...order.get_orderlines()];

const AxsPosGlobalState = (PosGlobalState) =>
    class extends PosGlobalState {
        async after_load_server_data() {
            this.axsStock = {};
            this.axsStockLoaded = false;
            const res = await super.after_load_server_data(...arguments);
            if (this.config.axs_stock) {
                await this.axsRefreshStock();
            }
            return res;
        }
        axsRpc(model, method, args) {
            return this.env.services.rpc({ model, method, args });
        }
        axsProduct(field) {
            const value = this.config[field];
            return value ? this.db.get_product_by_id(value[0]) : undefined;
        }
        axsIsDiscountLine(line) {
            const product = this.config.axs_discount_product_id;
            return Boolean(product) && line.get_product().id === product[0] && !line.axs_coupon_code;
        }
        axsDiscountableLines(order) {
            const tip = this.config.tip_product_id && this.config.tip_product_id[0];
            const coupon = this.config.axs_coupon_product_id && this.config.axs_coupon_product_id[0];
            return lines(order).filter(
                (line) =>
                    !this.axsIsDiscountLine(line) &&
                    !line.axs_coupon_code &&
                    line.get_product().id !== tip &&
                    line.get_product().id !== coupon
            );
        }
        axsDiscountableTotal(order) {
            return this.axsDiscountableLines(order).reduce(
                (sum, line) => sum + line.get_all_prices().priceWithTax,
                0
            );
        }
        axsAlert(title, body) {
            Gui.showPopup("ErrorPopup", { title, body });
        }
        axsNotify(message) {
            Gui.showNotification(message, 3000);
        }
        axsFormatQty(qty) {
            const rounded = Math.round(qty * 1000) / 1000;
            return String(rounded);
        }
        // -------------------------------------------------------------- discounts and coupons
        axsAddReductionLines(order, { product, percent, fixedAmount = null, couponCode = false, label = false }) {
            const groups = {};
            for (const line of this.axsDiscountableLines(order)) {
                const key = order._get_tax_group_key(line);
                (groups[key] = groups[key] || []).push(line);
            }
            const added = [];
            for (const [taxKey, groupLines] of Object.entries(groups)) {
                const taxIds = taxKey.split(",").filter(Boolean).map(Number);
                const base = order.calculate_base_amount(taxIds, groupLines);
                const price = (-percent / 100) * base;
                if (price < 0) {
                    order.add_product(product, {
                        price,
                        lst_price: price,
                        tax_ids: taxIds,
                        merge: false,
                        description: label || undefined,
                        extras: {
                            price_automatically_set: true,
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
                    const last = added[added.length - 1];
                    const withTax = last.get_all_prices().priceWithTax;
                    const ratio = withTax ? last.get_unit_price() / withTax : 1;
                    last.set_unit_price(last.get_unit_price() - diff * ratio);
                }
            }
            return added;
        }
        axsApplyDiscount(order, kind, value) {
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
                    sprintf(_t("The highest discount allowed on this point of sale is %s."), `${maxPercent}%`)
                );
                return false;
            }
            if (kind === "fixed" && maxAmount && value > maxAmount + 1e-9) {
                this.axsAlert(
                    _t("Discount too high"),
                    sprintf(_t("The highest discount amount allowed is %s."), this.format_currency(maxAmount))
                );
                return false;
            }
            if (kind === "fixed" && value > total) {
                this.axsAlert(_t("Discount too high"), _t("The discount cannot exceed the order total."));
                return false;
            }
            lines(order)
                .filter((line) => this.axsIsDiscountLine(line))
                .forEach((line) => order.remove_orderline(line));
            this.axsAddReductionLines(order, {
                product,
                percent,
                fixedAmount: kind === "fixed" ? value : null,
                label: kind === "percent" ? `${value}%` : false,
            });
            return true;
        }
        async axsApplyCoupon(order, code) {
            const total = this.axsDiscountableTotal(order);
            if (total <= 0) {
                this.axsAlert(_t("Empty order"), _t("Add products before applying a coupon."));
                return false;
            }
            const partner = order.get_partner();
            const result = await this.axsRpc("axs.pos.coupon", "axs_check_for_pos", [
                code,
                this.config.id,
                partner ? partner.id : false,
                total,
            ]);
            if (!result.ok) {
                this.axsAlert(_t("Coupon not applied"), result.message);
                return false;
            }
            const coupon = result.coupon;
            if (lines(order).some((line) => line.axs_coupon_code === coupon.code)) {
                this.axsAlert(_t("Coupon already applied"), _t("This coupon is already on the order."));
                return false;
            }
            const product = this.axsProduct("axs_coupon_product_id");
            const value = coupon.kind === "percent" ? coupon.value : Math.min(coupon.value, total);
            const percent = coupon.kind === "percent" ? value : (value / total) * 100;
            this.axsAddReductionLines(order, {
                product,
                percent,
                fixedAmount: coupon.kind === "fixed" ? value : null,
                couponCode: coupon.code,
                label: coupon.code,
            });
            this.axsNotify(sprintf(_t("Coupon %s applied."), coupon.code));
            return true;
        }
        // -------------------------------------------------------------- stock
        async axsRefreshStock() {
            if (!this.config.axs_stock) {
                return;
            }
            try {
                const levels = await this.axsRpc("pos.config", "axs_stock_levels", [[this.config.id]]);
                this.axsStock = Object.fromEntries(
                    Object.entries(levels.products || {}).map(([id, qty]) => [Number(id), qty])
                );
                this.axsStockLoaded = true;
            } catch {
                // offline: keep the last known quantities
            }
        }
        axsStockOf(product) {
            if (!this.config.axs_stock || !this.axsStockLoaded || !product) {
                return null;
            }
            const qty = this.axsStock[product.id];
            return qty === undefined ? null : qty;
        }
        axsQtyInOrders(product, order) {
            return lines(order)
                .filter((line) => line.get_product().id === product.id)
                .reduce((sum, line) => sum + line.get_quantity(), 0);
        }
        axsStockBadge(product) {
            const qty = this.axsStockOf(product);
            if (qty === null) {
                return null;
            }
            const order = this.get_order();
            const left = qty - (order ? this.axsQtyInOrders(product, order) : 0);
            const level = left <= 0 ? "out" : left <= (this.config.axs_stock_low || 0) ? "low" : "ok";
            return { qty: this.axsFormatQty(left), level };
        }
        axsStockProblems(order) {
            if (!this.config.axs_stock || !this.config.axs_stock_deny) {
                return [];
            }
            const byProduct = new Map();
            for (const line of lines(order)) {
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
                        sprintf(_t("%s: %s asked, %s in stock"), product.display_name,
                            this.axsFormatQty(qty), this.axsFormatQty(Math.max(stock, 0)))
                    );
                }
            }
            return problems;
        }
        axsCheckAddedStock(order, product, added) {
            if (!this.config.axs_stock || !this.config.axs_stock_deny || !(added > 0)) {
                return true;
            }
            const stock = this.axsStockOf(product);
            if (stock === null || this.axsQtyInOrders(product, order) <= stock + 1e-9) {
                return true;
            }
            const same = lines(order).filter((l) => l.get_product().id === product.id);
            const line = same[same.length - 1];
            if (line) {
                if (line.get_quantity() - added > 1e-9) {
                    line.set_quantity(line.get_quantity() - added);
                } else {
                    order.remove_orderline(line);
                }
            }
            this.axsAlert(
                _t("Out of stock"),
                sprintf(_t("%s: only %s in stock."), product.display_name, this.axsFormatQty(Math.max(stock, 0)))
            );
            return false;
        }
        _flush_orders() {
            const res = super._flush_orders(...arguments);
            if (this.config.axs_stock) {
                Promise.resolve(res).finally(() => {
                    clearTimeout(this.axsStockTimer);
                    this.axsStockTimer = setTimeout(() => this.axsRefreshStock(), 500);
                });
            }
            return res;
        }
        // -------------------------------------------------------------- reorder, returns, quotations
        axsReorderableLines(order) {
            const ids = ["axs_discount_product_id", "axs_coupon_product_id", "tip_product_id"]
                .map((field) => this.config[field] && this.config[field][0]);
            return lines(order).filter(
                (line) =>
                    line.get_quantity() > 0 && !line.axs_coupon_code && !ids.includes(line.get_product().id)
            );
        }
        axsReorder(source, factor = 1) {
            const skipped = [];
            const order = this.add_new_order();
            if (source.get_partner()) {
                order.set_partner(source.get_partner());
            }
            for (const line of this.axsReorderableLines(source)) {
                const product = this.db.get_product_by_id(line.get_product().id);
                if (!product || !product.available_in_pos) {
                    skipped.push(line.get_product().display_name);
                    continue;
                }
                order.add_product(product, { quantity: line.get_quantity() * factor, merge: false });
                const newLine = order.get_last_orderline();
                if (newLine && line.get_customer_note()) {
                    newLine.set_customer_note(line.get_customer_note());
                }
            }
            Gui.showScreen("ProductScreen");
            if (skipped.length) {
                this.axsAlert(
                    _t("Some products were not copied"),
                    sprintf(_t("These products are no longer sold in this point of sale: %s"), skipped.join(", "))
                );
            }
            return order;
        }
        async axsHandleScan(code) {
            if (!code) {
                return false;
            }
            if (this.config.axs_return_scan && code.startsWith(RETURN_PREFIX) && code.length > RETURN_PREFIX.length) {
                Gui.showScreen("TicketScreen", {
                    ui: {
                        filter: "SYNCED",
                        searchDetails: { fieldName: "RECEIPT_NUMBER", searchTerm: code.slice(RETURN_PREFIX.length) },
                    },
                });
                return true;
            }
            if (this.config.axs_coupon && !this.db.get_product_by_barcode(code)) {
                const order = this.get_order();
                const partner = order && order.get_partner();
                const result = await this.axsRpc("axs.pos.coupon", "axs_check_for_pos", [
                    code,
                    this.config.id,
                    partner ? partner.id : false,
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
        }
        async axsCreateQuotation(order) {
            const partner = order.get_partner();
            if (!partner) {
                this.axsAlert(_t("Customer needed"), _t("Select a customer before creating a quotation."));
                return false;
            }
            const data = lines(order).map((line) => ({
                product_id: line.get_product().id,
                qty: line.get_quantity(),
                price_unit: line.get_unit_price(),
                discount: line.get_discount(),
                note: line.get_customer_note() || "",
            }));
            if (!data.length) {
                this.axsAlert(_t("Empty order"), _t("Add products before creating a quotation."));
                return false;
            }
            const result = await this.axsRpc("pos.config", "axs_create_sale_order", [
                [this.config.id],
                { partner_id: partner.id, pricelist_id: order.pricelist ? order.pricelist.id : false, note: "", lines: data },
            ]);
            this.removeOrder(order);
            this.add_new_order();
            this.axsNotify(
                result.state === "draft"
                    ? sprintf(_t("Quotation %s created for %s."), result.name, partner.name)
                    : sprintf(_t("Sales order %s created for %s."), result.name, partner.name)
            );
            return result;
        }
    };
Registries.Model.extend(PosGlobalState, AxsPosGlobalState);

const AxsOrderline = (Orderline) =>
    class extends Orderline {
        init_from_JSON(json) {
            super.init_from_JSON(...arguments);
            this.axs_coupon_code = json.axs_coupon_code || false;
        }
        export_as_JSON() {
            const json = super.export_as_JSON(...arguments);
            json.axs_coupon_code = this.axs_coupon_code || false;
            return json;
        }
    };
Registries.Model.extend(Orderline, AxsOrderline);

const AxsOrder = (Order) =>
    class extends Order {
        add_product(product, options) {
            const res = super.add_product(...arguments);
            if (this.pos.config.axs_stock_deny) {
                this.pos.axsCheckAddedStock(this, product, (options && options.quantity) || 1);
            }
            return res;
        }
        set_partner(partner) {
            super.set_partner(...arguments);
            if (partner && this.pos.config.axs_invoice_default && !this.finalized) {
                this.set_to_invoice(true);
            }
        }
        axsReceiptData() {
            const config = this.pos.config;
            const all = lines(this);
            const discountProduct = config.axs_discount_product_id && config.axs_discount_product_id[0];
            const tip = config.tip_product_id && config.tip_product_id[0];
            const isReduction = (line) => Boolean(line.axs_coupon_code) || line.get_product().id === discountProduct;
            const itemCount = all
                .filter((line) => !isReduction(line) && line.get_product().id !== tip)
                .reduce((sum, line) => sum + line.get_quantity(), 0);
            const reductions = -all.filter(isReduction).reduce((sum, line) => sum + line.get_all_prices().priceWithTax, 0);
            const coupons = [...new Set(all.map((line) => line.axs_coupon_code).filter(Boolean))];
            const code = (this.name || "").replace(/^Order /, "");
            return {
                showCount: config.axs_receipt_count,
                itemCountLabel: this.pos.axsFormatQty(itemCount),
                savings: reductions,
                coupons,
                barcode: config.axs_return_scan && code ? code128DataUri(RETURN_PREFIX + code) : false,
                labelCount: _t("Number of items"),
                labelSavings: _t("You saved"),
                labelCoupons: _t("Coupon"),
            };
        }
        export_for_printing() {
            const data = super.export_for_printing(...arguments);
            data.axs = this.axsReceiptData();
            data.axs.savings += data.total_discount || 0;
            data.axs.showSavings = this.pos.config.axs_receipt_savings && data.axs.savings > 0.000001;
            return data;
        }
    };
Registries.Model.extend(Order, AxsOrder);
