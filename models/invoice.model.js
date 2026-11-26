const db = require('../config/db');
const CompanyCredentialsModel = require('./companyCredentials.model');

class InvoiceModel {
  static async initTable() {
    try {
      await db.query(`ALTER TABLE invoice ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;`);
      await db.query(`ALTER TABLE invoice ADD COLUMN IF NOT EXISTS invoice_date TIMESTAMP WITH TIME ZONE;`);
    } catch (e) {}
  }

  static async generateInvoiceFromOrder(orderId, optionsOrDate = null) {
    await this.initTable();
    const orderRes = await db.query(`SELECT * FROM orders WHERE order_id = $1`, [orderId]);
    if (!orderRes.rows[0]) throw new Error('Order not found');
    const order = orderRes.rows[0];

    let invoiceDate = optionsOrDate;
    if (optionsOrDate && typeof optionsOrDate === 'object') {
      invoiceDate = optionsOrDate.invoiceDate || optionsOrDate.date || optionsOrDate.invoice_date;
    }
    let targetDate;
    if (invoiceDate) {
      const match = String(invoiceDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (match) {
        targetDate = new Date(Date.UTC(parseInt(match[1], 10), parseInt(match[2], 10) - 1, parseInt(match[3], 10), 12, 0, 0));
      } else {
        targetDate = new Date(invoiceDate);
      }
    }
    if (!targetDate || isNaN(targetDate.getTime())) {
      targetDate = new Date();
    }
    const year = targetDate.getFullYear();
    const isCash = Boolean((order.payment_type || '').toLowerCase().includes('cash'));
    const isTaxOff = Number(order.gst_amount || 0) === 0;
    const isCashMemo = (isCash && isTaxOff);
    const targetPrefix = isCashMemo ? 'CSH-' : 'INV-';

    const existingRes = await db.query(`SELECT * FROM invoice WHERE order_id = $1`, [orderId]);
    let inv = existingRes.rows[0];

    const paidAmount = parseFloat(order.paid_amount || 0);
    const creditAmount = parseFloat(order.credit_amount || (order.total_amount - paidAmount));
    const paymentStatus = creditAmount <= 0 ? 'Paid' : paidAmount > 0 ? 'Partial' : 'Unpaid';

    if (inv) {
      // Keep existing invoice number intact - never change an issued invoice number!
      const updateRes = await db.query(
        `UPDATE invoice 
         SET paid_amount = $1, remaining_amount = $2, payment_status = $3, status = 'Issued', 
             created_at = $4, invoice_date = $4, updated_at = CURRENT_TIMESTAMP
         WHERE invoice_id = $5
         RETURNING *`,
        [paidAmount, creditAmount, paymentStatus, targetDate, inv.invoice_id]
      );
      return updateRes.rows[0];
    } else {
      // Calculate next sequence number for this prefix & year
      const prefixPattern = `${targetPrefix}${year}-%`;
      const numRes = await db.query(
        `SELECT invoice_number FROM invoice WHERE invoice_number LIKE $1`,
        [prefixPattern]
      );

      let maxSeq = 0;
      const regex = new RegExp(`^${targetPrefix}${year}-(\\d+)$`);
      for (const row of numRes.rows) {
        const match = (row.invoice_number || '').match(regex);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }

      let candidateSeq = Math.max(maxSeq + 1, 1);
      let candidateNumber = `${targetPrefix}${year}-${candidateSeq.toString().padStart(4, '0')}`;

      // Insert with collision detection and auto-retry to guarantee 100% collision-free save
      let insertedRow = null;
      let attempts = 0;
      while (!insertedRow && attempts < 25) {
        try {
          // Double check existence
          const check = await db.query(`SELECT 1 FROM invoice WHERE invoice_number = $1 LIMIT 1`, [candidateNumber]);
          if (check.rows.length > 0) {
            candidateSeq++;
            candidateNumber = `${targetPrefix}${year}-${candidateSeq.toString().padStart(4, '0')}`;
            attempts++;
            continue;
          }

          const insertRes = await db.query(
            `INSERT INTO invoice (
               order_id, user_id, invoice_number, paid_amount, remaining_amount, 
               payment_status, status, delivery_charge, discount_amount, created_at, invoice_date
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
             RETURNING *`,
            [orderId, order.user_id, candidateNumber, paidAmount, creditAmount, paymentStatus, 'Issued', parseFloat(order.delivery_charge || 0), parseFloat(order.discount_amount || 0), targetDate]
          );
          insertedRow = insertRes.rows[0];
        } catch (insertErr) {
          if (insertErr.code === '23505') {
            candidateSeq++;
            candidateNumber = `${targetPrefix}${year}-${candidateSeq.toString().padStart(4, '0')}`;
            attempts++;
          } else {
            throw insertErr;
          }
        }
      }

      return insertedRow;
    }
  }

  static async findByOrderId(orderId) {
    const query = `
      SELECT i.*, COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as company_name,
             COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as customer_name, 
             COALESCE(u.email, 'client@gbcabinetdoors.ca') as customer_email, u.mobile_number as customer_mobile,
             o.address, o.pincode, o.total_amount, o.subtotal, o.gst_amount, o.pst_amount, o.paid_amount as order_paid_amount, o.credit_amount, o.pst_number as customer_pst_number, o.payment_type,
             COALESCE(o.ship_to_name, i.ship_to_name) as ship_to_name, COALESCE(o.ship_to_address, i.ship_to_address) as ship_to_address, COALESCE(o.delivery_notes, i.delivery_notes) as delivery_notes, COALESCE(o.delivery_charge, i.delivery_charge, 0) as delivery_charge,
             COALESCE(o.discount_amount, i.discount_amount, 0) as discount_amount
      FROM invoice i
      LEFT JOIN users u ON i.user_id = u.id
      JOIN orders o ON i.order_id = o.order_id
      WHERE i.order_id = $1
    `;
    const result = await db.query(query, [orderId]);
    if (!result.rows[0]) return null;

    const inv = result.rows[0];
    const credentials = await CompanyCredentialsModel.getCredentials();
    inv.company_credentials = credentials;

    // Fetch line items
    const itemsRes = await db.query(
      `SELECT oi.*, p.product_name, p.product_description, p.category_id
       FROM order_items oi
       JOIN products p ON oi.product_id = p.p_id
       WHERE oi.order_id = $1`,
      [orderId]
    );
    inv.items = itemsRes.rows || [];
    if (!inv.items || inv.items.length === 0) {
      const sizingRes = await db.query(`SELECT osi.*, c.category_name FROM order_sizing_items osi LEFT JOIN category c ON osi.category_id = c.category_id WHERE osi.order_id = $1 ORDER BY osi.sort_order ASC`, [inv.order_id || orderId]);
      inv.items = sizingRes.rows || [];
    }

    return inv;
  }

  static async findById(invoiceId) {
    const query = `
      SELECT i.*, COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as company_name,
             COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as customer_name, 
             COALESCE(u.email, 'client@gbcabinetdoors.ca') as customer_email, u.mobile_number as customer_mobile,
             o.address, o.pincode, o.total_amount, o.subtotal, o.gst_amount, o.pst_amount, o.paid_amount as order_paid_amount, o.credit_amount, o.pst_number as customer_pst_number, o.payment_type,
             COALESCE(o.delivery_charge, i.delivery_charge, 0) as delivery_charge,
             COALESCE(o.discount_amount, i.discount_amount, 0) as discount_amount
      FROM invoice i
      LEFT JOIN users u ON i.user_id = u.id
      LEFT JOIN orders o ON i.order_id = o.order_id
      WHERE i.invoice_id = $1
    `;
    const result = await db.query(query, [invoiceId]);
    if (!result.rows[0]) return null;

    const inv = result.rows[0];
    const credentials = await CompanyCredentialsModel.getCredentials();
    inv.company_credentials = credentials;

    if (inv.order_id) {
      const itemsRes = await db.query(
        `SELECT oi.*, p.product_name, p.product_description, p.category_id
         FROM order_items oi
         JOIN products p ON oi.product_id = p.p_id
         WHERE oi.order_id = $1`,
        [inv.order_id]
      );
      inv.items = itemsRes.rows || [];
    } else {
      inv.items = [];
    }

    return inv;
  }

  static async findAll({ userId, paymentStatus, limit = 50, offset = 0 }) {
    let query = `
      SELECT i.*, COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as company_name,
             COALESCE(NULLIF(o.company_name, ''), u.company_name, NULLIF(o.custom_client_name, ''), u.name, 'Valued Company') as customer_name, 
             COALESCE(u.email, 'client@gbcabinetdoors.ca') as customer_email, u.mobile_number as customer_mobile,
             COALESCE(o.total_amount, i.paid_amount + i.remaining_amount) as total_amount,
             o.subtotal, o.gst_amount, o.pst_amount, o.address, o.pincode, o.pst_number as customer_pst_number, o.payment_type,
             COALESCE(o.delivery_charge, i.delivery_charge, 0) as delivery_charge,
             COALESCE(o.discount_amount, i.discount_amount, 0) as discount_amount
      FROM invoice i
      LEFT JOIN users u ON i.user_id = u.id
      LEFT JOIN orders o ON i.order_id = o.order_id
      WHERE 1=1
    `;
    const params = [];

    if (userId) {
      params.push(userId);
      query += ` AND i.user_id = $${params.length}`;
    }
    if (paymentStatus) {
      params.push(paymentStatus);
      query += ` AND i.payment_status = $${params.length}`;
    }

    query += ` ORDER BY i.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const result = await db.query(query, params);
    let invoices = result.rows || [];

    const credentials = await CompanyCredentialsModel.getCredentials();
    invoices = invoices.map((inv) => {
      inv.company_credentials = credentials;
      return inv;
    });

    for (const inv of invoices) {
      if (inv.order_id) {
        const itemsRes = await db.query(
          `SELECT oi.*, p.product_name, p.product_description
           FROM order_items oi
           JOIN products p ON oi.product_id = p.p_id
           WHERE oi.order_id = $1`,
          [inv.order_id]
        );
        inv.items = itemsRes.rows || [];
      } else {
        inv.items = [];
      }
    }

    invoices.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    return invoices;
  }

  static async updateEmailStatus(invoiceId, { email_sent, email_sent_at, email_message_id, email_error }) {
    const query = `
      UPDATE invoice
      SET email_sent = $1,
          email_sent_at = $2,
          email_message_id = $3,
          email_error = $4
      WHERE invoice_id = $15 OR order_id = $15
      RETURNING *
    `;
    // We bind parameters carefully
    const res = await db.query(
      `UPDATE invoice
       SET email_sent = $1,
           email_sent_at = $2,
           email_message_id = $3,
           email_error = $4
       WHERE invoice_id = $5 OR order_id = $5
       RETURNING *`,
      [email_sent, email_sent_at || new Date(), email_message_id || null, email_error || null, invoiceId]
    );
    return res.rows[0] || null;
  }

  static async revertInvoice(invoiceIdOrOrderId) {
    const query = `
      SELECT * FROM invoice 
      WHERE invoice_id::text = $1 
         OR order_id::text = $1 
         OR invoice_number = $1
      LIMIT 1
    `;
    const result = await db.query(query, [String(invoiceIdOrOrderId)]);
    let inv = result.rows[0];

    let targetOrderId = null;
    if (inv) {
      targetOrderId = inv.order_id;
      await db.query(`DELETE FROM invoice WHERE invoice_id = $1`, [inv.invoice_id]);
    } else {
      const ordRes = await db.query(`SELECT order_id FROM orders WHERE order_id::text = $1`, [String(invoiceIdOrOrderId)]);
      if (ordRes.rows[0]) {
        targetOrderId = ordRes.rows[0].order_id;
        await db.query(`DELETE FROM invoice WHERE order_id = $1`, [targetOrderId]);
      }
    }

    if (targetOrderId) {
      await db.query(
        `UPDATE orders 
         SET status = 'Pending', is_quotation = false, updated_at = CURRENT_TIMESTAMP 
         WHERE order_id = $1`,
        [targetOrderId]
      );
    }

    return {
      reverted: true,
      invoice_id: inv?.invoice_id || null,
      order_id: targetOrderId,
      invoice_number: inv?.invoice_number || null,
    };
  }

  static async updateInvoiceDate(targetId, invoiceDate) {
    await this.initTable();
    try {
      await db.query(`ALTER TABLE invoice ADD COLUMN IF NOT EXISTS invoice_date DATE;`);
    } catch (e) {}

    const parts = String(invoiceDate).split('-');
    let targetDate;
    if (parts.length === 3) {
      targetDate = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10), 12, 0, 0));
    } else {
      targetDate = new Date(invoiceDate);
    }

    const result = await db.query(
      `UPDATE invoice 
       SET created_at = $1, invoice_date = $1, updated_at = CURRENT_TIMESTAMP
       WHERE invoice_id::text = $2 
          OR order_id::text = $2 
          OR invoice_number = $2
       RETURNING *`,
      [targetDate, String(targetId)]
    );

    if (result.rows.length === 0) {
      const invCheck = await db.query(
        `SELECT * FROM invoice WHERE order_id::text = $1 LIMIT 1`,
        [String(targetId)]
      );
      if (invCheck.rows.length > 0) {
        const res2 = await db.query(
          `UPDATE invoice 
           SET created_at = $1, invoice_date = $1, updated_at = CURRENT_TIMESTAMP
           WHERE invoice_id = $2
           RETURNING *`,
          [targetDate, invCheck.rows[0].invoice_id]
        );
        return res2.rows[0];
      }
      throw new Error(`Invoice not found for ID: ${targetId}`);
    }

    return result.rows[0];
  }
}

module.exports = InvoiceModel;

