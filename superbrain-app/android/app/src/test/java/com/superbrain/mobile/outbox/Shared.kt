package com.superbrain.mobile.outbox

import org.json.JSONObject
import java.io.File

fun shared(name: String): JSONObject = JSONObject(
    generateSequence(File("").absoluteFile) { it.parentFile }
        .map { File(it, "shared/$name") }
        .first { it.exists() }
        .readText()
)

class MapMarks : Marks {
    val values = mutableMapOf<String, Long>()
    override fun get(name: String) = values[name]
    override fun set(name: String, value: Long?) {
        if (value == null) values.remove(name) else values[name] = value
    }
}
