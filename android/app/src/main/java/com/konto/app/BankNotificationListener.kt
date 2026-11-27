package com.konto.app

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

class BankNotificationListener : NotificationListenerService() {

    companion object {
        private const val TAG = "KontoBankListener"
        private const val PREFS_NAME = "konto_prefs"
        private const val KEY_PENDING = "pending_notifications"
        private const val DEDUPLICATE_WINDOW_MS = 15000L // 15 segundos para la misma compra

        private var lastPurchaseKey: String? = null
        private var lastPurchaseTime: Long = 0L

        fun requestRebindIfPossible(context: Context) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    val component = ComponentName(context, BankNotificationListener::class.java)
                    requestRebind(component)
                    Log.d(TAG, "requestRebind solicitado con éxito para BankNotificationListener")
                }
            } catch (e: Exception) {
                Log.e(TAG, "No se pudo solicitar requestRebind", e)
            }
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        Log.i(TAG, "BankNotificationListener CONECTADO y escuchando notificaciones activamente")
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        Log.w(TAG, "BankNotificationListener DESCONECTADO por el sistema. Intentando reconectar...")
        requestRebindIfPossible(this)
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        super.onNotificationPosted(sbn)
        if (sbn == null) return

        // 0. CRÍTICO: NUNCA procesar notificaciones emitidas por nuestra propia aplicación Konto
        val packageName = sbn.packageName?.trim() ?: ""
        val myPackage = applicationContext.packageName ?: "com.konto.app"
        if (packageName.equals(myPackage, ignoreCase = true) ||
            packageName.equals("com.konto.app", ignoreCase = true)) {
            return
        }

        // 1. FILTRADO EXCLUSIVO: Únicamente procesar la app oficial de Swedbank.
        // Se descartan correos (Gmail, Outlook), apps de compras (Amazon), wallets y cualquier
        // otra aplicación para evitar la duplicación de gastos al hacer compras online.
        if (!packageName.contains("swedbank", ignoreCase = true)) {
            return
        }

        // 2. Ignorar notificaciones persistentes (ej. reproductor de música, descargas) y apps del sistema
        if (sbn.isOngoing) {
            return
        }
        if (packageName.equals("android", ignoreCase = true) ||
            packageName.equals("com.android.systemui", ignoreCase = true) ||
            packageName.equals("com.android.vending", ignoreCase = true) ||
            packageName.equals("com.google.android.googlequicksearchbox", ignoreCase = true)) {
            return
        }

        val extras = sbn.notification?.extras ?: return

        // Extraer todos los campos de texto posibles que usan las apps bancarias y wallets
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim()
            ?: extras.getCharSequence(Notification.EXTRA_TITLE_BIG)?.toString()?.trim()
            ?: ""

        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim() ?: ""
        val normalText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim() ?: ""
        val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim() ?: ""
        val infoText = extras.getCharSequence(Notification.EXTRA_INFO_TEXT)?.toString()?.trim() ?: ""

        val text = when {
            bigText.isNotEmpty() -> bigText
            normalText.isNotEmpty() -> normalText
            subText.isNotEmpty() -> subText
            infoText.isNotEmpty() -> infoText
            else -> ""
        }

        val combinedContent = "$title $text $subText $infoText".trim()
        val lower = combinedContent.lowercase()

        // CRÍTICO: SÓLO DETECTAR NOTIFICACIONES QUE CONTENGAN "RECEIVED" O "PAID" (HAS BEEN SENT TO...)
        val isReceived = lower.contains("received")
        val isPaid = lower.contains("paid") || lower.contains("has been sent to") || lower.contains("sent to")

        if (!isReceived && !isPaid) {
            Log.d(TAG, "Notificación Swedbank descartada (no contiene 'received' ni 'paid'/'sent to'): $combinedContent")
            return
        }

        // Tipo estricto: RECEIVED = ingreso, PAID / HAS BEEN SENT TO = gasto
        val tipo = if (isReceived && !isPaid) {
            "ingreso"
        } else if (isPaid && !isReceived) {
            "gasto"
        } else {
            val idxReceived = lower.indexOf("received")
            val idxPaid = if (lower.contains("paid")) lower.indexOf("paid") else Int.MAX_VALUE
            val idxSent = if (lower.contains("sent to")) lower.indexOf("sent to") else Int.MAX_VALUE
            val minExpense = minOf(idxPaid, idxSent)
            if (idxReceived < minExpense) "ingreso" else "gasto"
        }

        // Extraer importe monetario: si no hay un importe numérico positivo, no es una compra/ingreso
        val monto = KontoNotificationManager.extraerMonto(combinedContent)
        if (monto <= 0.0) {
            Log.d(TAG, "Notificación Swedbank descartada (importe 0 o no detectable): $combinedContent")
            return
        }

        val comercio = KontoNotificationManager.extraerComercio(combinedContent)

        // 4. Mecanismo anti-duplicados estricto por compra (ventana de 10s para mismo banco, monto y comercio)
        val purchaseKey = "$packageName|${"%.2f".format(java.util.Locale.US, monto)}|${comercio.uppercase()}|$tipo"
        val currentTime = System.currentTimeMillis()
        if (purchaseKey == lastPurchaseKey && (currentTime - lastPurchaseTime) < DEDUPLICATE_WINDOW_MS) {
            Log.d(TAG, "Notificación duplicada ignorada (misma compra en 10s): $purchaseKey")
            return
        }
        lastPurchaseKey = purchaseKey
        lastPurchaseTime = currentTime

        Log.i(TAG, "Notificación bancaria procesada: [$packageName] ($tipo) $comercio -> $monto €")

        val (categoriaId, nombreCategoria) = KontoNotificationManager.resolverCategoria(this, combinedContent, comercio)
        val txId = "tx-noti-${System.currentTimeMillis()}-${(100..999).random()}"

        // 5. Emitir EXACTAMENTE UNA notificación nativa interactiva de Konto en la barra de Android
        KontoNotificationManager.mostrarNotificacionGasto(
            context = this,
            txId = txId,
            monto = monto,
            comercio = comercio,
            categoriaId = categoriaId,
            nombreCategoria = nombreCategoria,
            tipo = tipo
        )

        // 6. SIEMPRE guardar en SharedPreferences para garantizar que la app nunca la pierda
        guardarEnColaPendientes(
            title = title,
            text = text,
            packageName = packageName,
            txId = txId,
            monto = monto,
            comercio = comercio,
            categoriaId = categoriaId,
            nombreCategoria = nombreCategoria,
            tipo = tipo
        )

        // 7. Si MainActivity está visible en primer plano y React listo, notificar también en tiempo real
        val activity = MainActivity.activeInstance
        if (activity != null && !activity.isFinishing && !activity.isDestroyed && activity.isActivityResumed && activity.isReactReady) {
            activity.dispatchTransactionDetails(
                title = title,
                text = text,
                packageName = packageName,
                txId = txId,
                monto = monto,
                comercio = comercio,
                categoriaId = categoriaId,
                nombreCategoria = nombreCategoria,
                confirmado = false,
                tipo = tipo
            )
        }
    }

    private fun guardarEnColaPendientes(
        title: String,
        text: String,
        packageName: String,
        txId: String,
        monto: Double,
        comercio: String,
        categoriaId: String,
        nombreCategoria: String,
        tipo: String = "gasto"
    ) {
        try {
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val jsonString = prefs.getString(KEY_PENDING, "[]") ?: "[]"
            val array = JSONArray(jsonString)

            val item = JSONObject().apply {
                put("title", title)
                put("text", text)
                put("packageName", packageName)
                put("txId", txId)
                put("monto", monto)
                put("comercio", comercio)
                put("categoriaId", categoriaId)
                put("nombreCategoria", nombreCategoria)
                put("confirmado", false)
                put("tipo", tipo)
                put("timestamp", System.currentTimeMillis())
            }

            array.put(item)
            prefs.edit().putString(KEY_PENDING, array.toString()).apply()
            Log.d(TAG, "Notificación guardada en cola offline: $txId ($monto € en $comercio)")
        } catch (e: Exception) {
            Log.e(TAG, "Error guardando notificación en SharedPreferences", e)
        }
    }
}
