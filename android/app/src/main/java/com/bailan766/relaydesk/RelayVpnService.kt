package com.bailan766.relaydesk
import android.net.VpnService
/** 阶段1 在此集成 sing-box libbox：Builder 建 TUN -> libbox 启动 -> 路由/分应用代理。 */
class RelayVpnService : VpnService() {
    override fun onStartCommand(intent: android.content.Intent?, flags: Int, startId: Int): Int = START_STICKY
}
