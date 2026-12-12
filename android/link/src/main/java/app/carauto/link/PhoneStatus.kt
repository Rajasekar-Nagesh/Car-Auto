package app.carauto.link

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import org.json.JSONArray
import org.json.JSONObject

/** Phone battery and mobile signal, shown on the car's status bar like Android Auto. */
object PhoneStatus {
    fun json(ctx: Context): JSONObject {
        val o = JSONObject()
        runCatching {
            val b = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (b != null) {
                val level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100).coerceAtLeast(1)
                if (level >= 0) o.put("battery", level * 100 / scale)
                val st = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                o.put("charging", st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL)
            }
        }
        val tm = ctx.getSystemService(TelephonyManager::class.java)
        runCatching {
            if (android.os.Build.VERSION.SDK_INT >= 28) tm?.signalStrength?.level?.let { o.put("signal", it) } // 0..4
        }
        runCatching { tm?.networkOperatorName?.takeIf { it.isNotBlank() }?.let { o.put("carrier", it) } }
        runCatching {
            @Suppress("MissingPermission")
            val t = tm?.dataNetworkType ?: TelephonyManager.NETWORK_TYPE_UNKNOWN
            netName(t)?.let { o.put("net", it) }
        }
        // Dual SIM: signal, network and carrier for every active SIM.
        runCatching {
            val sm = ctx.getSystemService(SubscriptionManager::class.java)
            @Suppress("MissingPermission")
            val subs = sm?.activeSubscriptionInfoList.orEmpty().sortedBy { it.simSlotIndex }
            if (subs.size > 1 && tm != null) {
                val dataSub = runCatching { SubscriptionManager.getDefaultDataSubscriptionId() }.getOrDefault(-1)
                val arr = JSONArray()
                subs.forEach { info ->
                    val t = tm.createForSubscriptionId(info.subscriptionId)
                    val o2 = JSONObject().put("slot", info.simSlotIndex + 1)
                    runCatching { if (android.os.Build.VERSION.SDK_INT >= 28) t.signalStrength?.level?.let { o2.put("signal", it) } }
                    runCatching {
                        @Suppress("MissingPermission")
                        netName(t.dataNetworkType)?.let { o2.put("net", it) }
                    }
                    (info.carrierName?.toString() ?: info.displayName?.toString())?.takeIf { it.isNotBlank() }?.let { o2.put("carrier", it) }
                    o2.put("data", info.subscriptionId == dataSub)
                    arr.put(o2)
                }
                o.put("sims", arr)
            }
        }
        runCatching {
            val cm = ctx.getSystemService(ConnectivityManager::class.java)
            val caps = cm.getNetworkCapabilities(cm.activeNetwork)
            o.put("wifi", caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET))
        }
        return o
    }

    private fun netName(t: Int): String? = when (t) {
        20 -> "5G" // NETWORK_TYPE_NR
        TelephonyManager.NETWORK_TYPE_LTE, 19 -> "4G"
        TelephonyManager.NETWORK_TYPE_HSPAP, TelephonyManager.NETWORK_TYPE_HSPA, TelephonyManager.NETWORK_TYPE_HSDPA,
        TelephonyManager.NETWORK_TYPE_HSUPA, TelephonyManager.NETWORK_TYPE_UMTS, TelephonyManager.NETWORK_TYPE_EVDO_0,
        TelephonyManager.NETWORK_TYPE_EVDO_A, TelephonyManager.NETWORK_TYPE_EVDO_B, TelephonyManager.NETWORK_TYPE_TD_SCDMA -> "3G"
        TelephonyManager.NETWORK_TYPE_EDGE, TelephonyManager.NETWORK_TYPE_GPRS, TelephonyManager.NETWORK_TYPE_CDMA,
        TelephonyManager.NETWORK_TYPE_1xRTT, TelephonyManager.NETWORK_TYPE_GSM -> "2G"
        else -> null
    }
}
