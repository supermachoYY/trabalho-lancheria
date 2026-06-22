const { defineString } = require('firebase-functions/params');
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');

// Inicializa o Firebase Admin
admin.initializeApp();
const db = admin.firestore();

// Define a variável de ambiente via params (nova forma recomendada)
const mercadopagoToken = defineString('MERCADOPAGO_TOKEN');

// ============================================================
// ENDPOINT 1 – Cria preferência de pagamento (PIX)
// ============================================================
exports.createPreference = functions.https.onRequest(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Lê o token da variável de ambiente (params)
  const accessToken = mercadopagoToken.value();
  if (!accessToken) {
    console.error('❌ Token do Mercado Pago não configurado');
    return res.status(500).json({ error: 'Token não configurado' });
  }

  const { total, itens, pedidoId } = req.body;
  if (!total || !itens || !itens.length || !pedidoId) {
    return res.status(400).json({ error: 'Dados incompletos' });
  }

  const client = new MercadoPagoConfig({ accessToken });
  const preference = new Preference(client);

  try {
    const body = {
      items: itens.map(item => ({
        title: item.nome,
        quantity: Number(item.quantidade),
        unit_price: Number(item.preco),
        currency_id: 'BRL',
      })),
      payment_methods: {
        excluded_payment_methods: [],
        excluded_payment_types: [],
        installments: 1,
      },
      point_of_interaction: {
        type: 'CHECKOUT_PIX',
      },
      back_urls: {
        success: `allanches://pagamento?status=approved&pedidoId=${pedidoId}`,
        failure: `allanches://pagamento?status=rejected&pedidoId=${pedidoId}`,
        pending: `allanches://pagamento?status=pending&pedidoId=${pedidoId}`,
      },
      auto_return: 'approved',
      external_reference: pedidoId,
      notification_url: `https://${req.headers.host}/webhook`,
    };

    const response = await preference.create({ body });
    console.log('✅ Preferência criada:', response.id);

    // Substitui o operador ?. por checagem tradicional (evita erro de parsing)
    const qrCodeBase64 = response.point_of_interaction && response.point_of_interaction.transaction_data
      ? response.point_of_interaction.transaction_data.qr_code_base64
      : null;
    const qrCodeText = response.point_of_interaction && response.point_of_interaction.transaction_data
      ? response.point_of_interaction.transaction_data.qr_code
      : null;

    if (!qrCodeBase64) {
      console.error('❌ QR Code não gerado. Verifique token de produção.');
      return res.status(500).json({ error: 'QR Code não gerado' });
    }

    res.status(200).json({
      preferenceId: response.id,
      qrCode: `data:image/png;base64,${qrCodeBase64}`,
      qrCodeText,
      externalReference: pedidoId,
    });
  } catch (error) {
    console.error('❌ Erro ao criar preferência:', error);
    res.status(500).json({ error: 'Erro interno ao criar pagamento' });
  }
});

// ============================================================
// ENDPOINT 2 – Webhook para notificações do Mercado Pago
// ============================================================
exports.webhook = functions.https.onRequest(async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).send('Method not allowed');
  }

  const accessToken = mercadopagoToken.value();
  if (!accessToken) {
    console.error('❌ Token do Mercado Pago não configurado');
    return res.status(500).send('Token não configurado');
  }

  const client = new MercadoPagoConfig({ accessToken });
  const paymentResource = new Payment(client);

  const notification = req.body;
  console.log('📬 Webhook recebido:', JSON.stringify(notification, null, 2));

  if (notification.type === 'payment') {
    const paymentId = notification.data.id;
    try {
      const { body } = await paymentResource.get({ id: paymentId });
      const { status, external_reference } = body;

      if (status === 'approved') {
        const pedidoRef = db.collection('pedidos').doc(external_reference);
        const pedidoSnap = await pedidoRef.get();
        if (!pedidoSnap.exists) {
          console.log(`⚠️ Pedido ${external_reference} não encontrado`);
          return res.status(200).send('OK');
        }

        const pedido = pedidoSnap.data();
        const batch = db.batch();
        batch.update(pedidoRef, {
          status: 'pago',
          pagoEm: admin.firestore.FieldValue.serverTimestamp(),
        });

        if (pedido.lanches && Array.isArray(pedido.lanches)) {
          for (const item of pedido.lanches) {
            const lancheRef = db.collection('lanches').doc(item.id);
            batch.update(lancheRef, {
              quantidadeDisponivel: admin.firestore.FieldValue.increment(-item.quantidade),
            });
          }
        }

        await batch.commit();
        console.log(`✅ Pedido ${external_reference} atualizado para PAGO.`);
      } else {
        console.log(`ℹ️ Pagamento ${paymentId} status: ${status}`);
      }
    } catch (error) {
      console.error('❌ Erro no webhook:', error);
    }
  }
  res.status(200).send('OK');
});