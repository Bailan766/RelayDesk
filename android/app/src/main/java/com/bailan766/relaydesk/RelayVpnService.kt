package com.bailan766.relaydesk

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import com.bailan766.relaydesk.bg.RelayPlatform
import com.bailan766.relaydesk.core.ConfigBuilder
import io.nekohasekai.libbox.CommandServer
import io.nekohasekai.libbox.CommandServerHandler
import io.nekohasekai.libbox.InterfaceUpdateListener
import io.nekohasekai.libbox.Libbox
import io.nekohasekai.libbox.OverrideOptions
import io.nekohasekai.libbox.SetupOptions
import io.nekohasekai.libbox.SystemProxyStatus
import java.io.File
import kotlin.concurrent.thread

/**
 * 真接管流量：libbox (sing-box) 内核进程内运行，TUN 入站 auto_route，
 * 出站 socket 经 VpnService.protect 绕开 TUN。配置由 ConfigBuilder 生成，
 * 与桌面版共享 outbound JSON / 分享链接格式。
 */
class RelayVpnService : VpnService(), CommandServerHandler {

    var tunFd: ParcelFileDescriptor? = null
    private var commandServer: CommandServer? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopCore()
            stopSelf()
            return START_NOT_STICKY
        }
        startForegroundCompat("启动中")
        val input = intent?.getStringExtra(EXTRA_INPUT)
            ?: getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_INPUT, null)
        if (input.isNullOrBlank()) {
            broadcastState("未配置节点")
            stopSelf()
            return START_NOT_STICKY
        }
        thread(name = "relaydesk-core") {
            try {
                val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
                val config = ConfigBuilder.buildConfig(
                    input,
                    prefs.getString(KEY_SELECTED, null),
                    prefs.getBoolean(KEY_STRICT, true),
                )
                Libbox.checkConfig(config)
                ensureSetup()
                val server = commandServer ?: Libbox.newCommandServer(this, RelayPlatform(this)).also {
                    it.start()
                    commandServer = it
                }
                server.startOrReloadService(config, OverrideOptions())
                running = true
                startForegroundCompat("已连接 · sing-box ${Libbox.version()}")
                broadcastState("已连接")
            } catch (e: Exception) {
                Log.e(TAG, "start core failed", e)
                running = false
                broadcastState("启动失败：${e.message}")
                stopCore()
                stopSelf()
            }
        }
        return START_STICKY
    }

    private fun ensureSetup() {
        synchronized(setupLock) {
            if (setupDone) return
            val working = File(filesDir, "sing-box").apply { mkdirs() }
            Libbox.setup(SetupOptions().apply {
                basePath = filesDir.absolutePath
                workingPath = working.absolutePath
                tempPath = cacheDir.absolutePath
                fixAndroidStack = true
                commandServerListenPort = 0
                logMaxLines = 3000
                debug = false
                appVersion = "2"
                appMarketingVersion = "0.3.0"
            })
            setupDone = true
        }
    }

    fun startNetworkMonitor(listener: InterfaceUpdateListener) {
        stopNetworkMonitor()
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = report(cm, network, listener)
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) =
                report(cm, network, listener)
            override fun onLost(network: Network) {
                cm.activeNetwork?.let { report(cm, it, listener) }
            }
        }
        networkCallback = callback
        cm.registerNetworkCallback(
            NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build(),
            callback,
        )
        cm.activeNetwork?.let { report(cm, it, listener) }
    }

    private fun report(cm: ConnectivityManager, network: Network, listener: InterfaceUpdateListener) {
        val link = cm.getLinkProperties(network) ?: return
        val name = link.interfaceName ?: return
        val caps = cm.getNetworkCapabilities(network)
        val metered = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true
        val index = runCatching {
            java.net.NetworkInterface.getByName(name)?.index ?: 0
        }.getOrDefault(0)
        listener.updateDefaultInterface(name, index, metered, false)
    }

    fun stopNetworkMonitor() {
        val callback = networkCallback ?: return
        networkCallback = null
        runCatching {
            (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager)
                .unregisterNetworkCallback(callback)
        }
    }

    private fun stopCore() {
        running = false
        stopNetworkMonitor()
        runCatching { commandServer?.closeService() }
        runCatching { commandServer?.close() }
        commandServer = null
        runCatching { tunFd?.close() }
        tunFd = null
        broadcastState("未连接")
    }

    override fun onRevoke() {
        stopCore()
        stopSelf()
        super.onRevoke()
    }

    override fun onDestroy() {
        stopCore()
        super.onDestroy()
    }

    override fun serviceStop() { stopCore(); stopSelf() }
    override fun serviceReload() {}
    override fun getSystemProxyStatus(): SystemProxyStatus =
        SystemProxyStatus().apply { available = false; enabled = false }
    override fun setSystemProxyEnabled(enabled: Boolean) {}
    override fun connectSSHAgent(): Int = throw UnsupportedOperationException("ssh agent")
    override fun triggerNativeCrash() {}
    override fun writeDebugMessage(message: String) { Log.d(TAG, message) }

    private fun startForegroundCompat(text: String) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "RelayDesk", NotificationManager.IMPORTANCE_LOW)
        )
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, RelayVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification: Notification = Notification.Builder(this, CHANNEL)
            .setContentTitle("RelayDesk")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "断开", stop).build())
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun broadcastState(state: String) {
        sendBroadcast(Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_STATE, state))
    }

    companion object {
        private const val TAG = "RelayVpnService"
        private const val CHANNEL = "relaydesk"
        private const val NOTIFICATION_ID = 1
        const val ACTION_STOP = "com.bailan766.relaydesk.STOP"
        const val ACTION_STATE = "com.bailan766.relaydesk.STATE"
        const val EXTRA_INPUT = "input"
        const val EXTRA_STATE = "state"
        const val PREFS = "relaydesk"
        const val KEY_INPUT = "node_input"
        const val KEY_SELECTED = "selected_node"
        const val KEY_STRICT = "strict_route"
        @Volatile var running: Boolean = false
        private val setupLock = Any()
        @Volatile private var setupDone = false
    }
}
