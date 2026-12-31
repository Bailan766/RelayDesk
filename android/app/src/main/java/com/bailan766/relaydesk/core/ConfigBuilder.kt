package com.bailan766.relaydesk.core

import android.net.Uri
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject

/**
 * 与桌面版共享节点格式：桌面 src/outbound.ts 编译出的 sing-box outbound JSON
 * 可直接粘贴进来；分享链接（vless/vmess/trojan/ss/hysteria2/tuic）转成同一
 * outbound 字段口径。订阅文本（多行链接或 Base64 包装）取全部节点做 selector。
 */
object ConfigBuilder {

    fun buildConfig(input: String, selectedTag: String? = null, strictRoute: Boolean = true): String {
        val outbounds = parseOutbounds(input)
        require(outbounds.isNotEmpty()) { "没有识别到节点" }
        val tags = outbounds.map { it.getString("tag") }
        val all = JSONArray()
        all.put(JSONObject().apply {
            put("type", "selector"); put("tag", "proxy")
            put("outbounds", JSONArray(tags))
            put("default", if (selectedTag in tags) selectedTag else tags.first())
        })
        outbounds.forEach { all.put(it) }
        all.put(JSONObject().apply { put("type", "direct"); put("tag", "direct") })
        all.put(JSONObject().apply { put("type", "block"); put("tag", "block") })

        return JSONObject().apply {
            put("log", JSONObject().apply { put("level", "info"); put("timestamp", true) })
            put("dns", JSONObject().apply {
                put("servers", JSONArray().apply {
                    put(JSONObject().apply {
                        put("type", "https"); put("tag", "remote")
                        put("server", "1.1.1.1"); put("detour", "proxy")
                    })
                    put(JSONObject().apply {
                        put("type", "local"); put("tag", "local")
                    })
                })
                put("final", "remote")
                put("strategy", "prefer_ipv4")
            })
            put("inbounds", JSONArray().apply {
                put(JSONObject().apply {
                    put("type", "tun"); put("tag", "tun-in")
                    put("address", JSONArray(listOf("172.19.0.1/30", "fdfe:dcba:9876::1/126")))
                    put("mtu", 9000)
                    put("auto_route", true)
                    put("strict_route", strictRoute)
                    put("stack", "mixed")
                })
            })
            put("outbounds", all)
            put("route", JSONObject().apply {
                put("rules", JSONArray().apply {
                    put(JSONObject().apply { put("action", "sniff") })
                    put(JSONObject().apply {
                        put("protocol", "dns"); put("action", "hijack-dns")
                    })
                    put(JSONObject().apply {
                        put("ip_is_private", true); put("outbound", "direct")
                    })
                })
                put("final", "proxy")
                put("auto_detect_interface", true)
                put("default_domain_resolver", "local")
            })
            put("experimental", JSONObject().apply {
                put("cache_file", JSONObject().apply { put("enabled", true) })
            })
        }.toString()
    }

    fun parseOutbounds(input: String): List<JSONObject> {
        val text = input.trim()
        // 桌面版 outbound JSON / 完整 sing-box 配置
        if (text.startsWith("{")) {
            val obj = JSONObject(text)
            if (obj.has("outbounds")) {
                val arr = obj.getJSONArray("outbounds")
                return (0 until arr.length()).map { arr.getJSONObject(it) }
                    .filter { it.optString("type") !in setOf("direct", "block", "selector", "urltest", "dns") }
                    .mapIndexed { i, o -> ensureTag(o, i) }
            }
            return listOf(ensureTag(obj, 0))
        }
        val decoded = decodeMaybeBase64(text)
        return decoded.lines().map { it.trim() }.filter { it.contains("://") }
            .mapIndexedNotNull { i, line -> runCatching { parseLink(line, i) }.getOrNull() }
    }

    private fun ensureTag(o: JSONObject, i: Int): JSONObject {
        if (o.optString("tag").isBlank()) o.put("tag", "node-${i + 1}")
        return o
    }

    private fun decodeMaybeBase64(text: String): String {
        if (text.contains("://")) return text
        return runCatching {
            String(Base64.decode(text.replace("\\s".toRegex(), ""), Base64.DEFAULT))
        }.getOrDefault(text)
    }

    private fun parseLink(line: String, i: Int): JSONObject {
        val uri = Uri.parse(line)
        val name = uri.fragment?.let { Uri.decode(it) }?.takeIf { it.isNotBlank() } ?: "node-${i + 1}"
        return when (uri.scheme?.lowercase()) {
            "vless" -> vless(uri, name)
            "trojan" -> trojan(uri, name)
            "ss" -> shadowsocks(line, name)
            "hysteria2", "hy2" -> hysteria2(uri, name)
            "tuic" -> tuic(uri, name)
            "vmess" -> vmess(line, name)
            else -> error("不支持的协议 ${uri.scheme}")
        }
    }

    private fun base(type: String, tag: String, uri: Uri, defaultPort: Int) = JSONObject().apply {
        put("type", type); put("tag", tag)
        put("server", uri.host ?: error("缺少服务器地址"))
        put("server_port", if (uri.port > 0) uri.port else defaultPort)
    }

    private fun transport(uri: Uri): JSONObject? = when (uri.getQueryParameter("type")) {
        "ws" -> JSONObject().apply {
            put("type", "ws")
            uri.getQueryParameter("path")?.let { put("path", it) }
            uri.getQueryParameter("host")?.let {
                put("headers", JSONObject().apply { put("Host", it) })
            }
        }
        "grpc" -> JSONObject().apply {
            put("type", "grpc")
            uri.getQueryParameter("serviceName")?.let { put("service_name", it) }
        }
        "http", "h2" -> JSONObject().apply {
            put("type", "http")
            uri.getQueryParameter("path")?.let { put("path", it) }
            uri.getQueryParameter("host")?.let { put("host", JSONArray(listOf(it))) }
        }
        else -> null
    }

    private fun tls(uri: Uri, force: Boolean = false): JSONObject? {
        val security = uri.getQueryParameter("security")
        if (!force && security !in setOf("tls", "reality")) return null
        return JSONObject().apply {
            put("enabled", true)
            (uri.getQueryParameter("sni") ?: uri.host)?.let { put("server_name", it) }
            if (uri.getQueryParameter("allowInsecure") == "1" ||
                uri.getQueryParameter("insecure") == "1"
            ) put("insecure", true)
            uri.getQueryParameter("alpn")?.let { put("alpn", JSONArray(it.split(","))) }
            uri.getQueryParameter("fp")?.let {
                put("utls", JSONObject().apply { put("enabled", true); put("fingerprint", it) })
            }
            if (security == "reality") {
                put("reality", JSONObject().apply {
                    put("enabled", true)
                    put("public_key", uri.getQueryParameter("pbk") ?: error("Reality 缺少 pbk"))
                    uri.getQueryParameter("sid")?.let { put("short_id", it) }
                })
            }
        }
    }

    private fun vless(uri: Uri, name: String) = base("vless", name, uri, 443).apply {
        put("uuid", Uri.decode(uri.userInfo ?: error("缺少 UUID")))
        uri.getQueryParameter("flow")?.let { put("flow", it) }
        transport(uri)?.let { put("transport", it) }
        tls(uri)?.let { put("tls", it) }
    }

    private fun trojan(uri: Uri, name: String) = base("trojan", name, uri, 443).apply {
        put("password", Uri.decode(uri.userInfo ?: error("缺少密码")))
        transport(uri)?.let { put("transport", it) }
        put("tls", tls(uri, force = true))
    }

    private fun hysteria2(uri: Uri, name: String) = base("hysteria2", name, uri, 443).apply {
        put("password", Uri.decode(uri.userInfo ?: error("缺少密码")))
        uri.getQueryParameter("obfs")?.let { obfs ->
            put("obfs", JSONObject().apply {
                put("type", obfs)
                put("password", uri.getQueryParameter("obfs-password") ?: "")
            })
        }
        put("tls", tls(uri, force = true))
    }

    private fun tuic(uri: Uri, name: String) = base("tuic", name, uri, 443).apply {
        val parts = Uri.decode(uri.userInfo ?: error("缺少 UUID:密码")).split(":", limit = 2)
        put("uuid", parts[0]); put("password", parts.getOrElse(1) { "" })
        uri.getQueryParameter("congestion_control")?.let { put("congestion_control", it) }
        put("tls", tls(uri, force = true))
    }

    private fun shadowsocks(line: String, name: String): JSONObject {
        val uri = Uri.parse(line)
        // SIP002: ss://base64(method:password)@host:port#name 或明文 userinfo
        val userInfo = Uri.decode(uri.userInfo ?: error("缺少 SS 凭据"))
        val cred = if (userInfo.contains(":")) userInfo else
            String(Base64.decode(userInfo, Base64.URL_SAFE or Base64.NO_WRAP))
        val parts = cred.split(":", limit = 2)
        return base("shadowsocks", name, uri, 8388).apply {
            put("method", parts[0]); put("password", parts.getOrElse(1) { "" })
        }
    }

    private fun vmess(line: String, name: String): JSONObject {
        val json = JSONObject(
            String(Base64.decode(line.removePrefix("vmess://"), Base64.DEFAULT))
        )
        return JSONObject().apply {
            put("type", "vmess"); put("tag", json.optString("ps", name))
            put("server", json.getString("add"))
            put("server_port", json.optString("port", "443").toInt())
            put("uuid", json.getString("id"))
            put("security", json.optString("scy", "auto"))
            put("alter_id", json.optString("aid", "0").toIntOrNull() ?: 0)
            when (json.optString("net")) {
                "ws" -> put("transport", JSONObject().apply {
                    put("type", "ws"); put("path", json.optString("path", "/"))
                    json.optString("host").takeIf { it.isNotBlank() }?.let {
                        put("headers", JSONObject().apply { put("Host", it) })
                    }
                })
                "grpc" -> put("transport", JSONObject().apply {
                    put("type", "grpc"); put("service_name", json.optString("path"))
                })
            }
            if (json.optString("tls") == "tls") {
                put("tls", JSONObject().apply {
                    put("enabled", true)
                    put("server_name", json.optString("sni", json.optString("host")))
                })
            }
        }
    }
}
