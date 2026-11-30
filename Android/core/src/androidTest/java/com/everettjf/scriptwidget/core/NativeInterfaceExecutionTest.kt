package com.everettjf.scriptwidget.core

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.everettjf.scriptwidget.core.runtime.InterfaceRPC
import com.everettjf.scriptwidget.core.runtime.NativeInterfaceExecutor
import com.everettjf.scriptwidget.core.runtime.SharedScripts
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class NativeInterfaceExecutionTest {
    @Test fun isolatedDraftDoesNotReceiveManifestDeclaredSystemOrStorageCapabilities() {
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val source = """async function ${'
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val current = AtomicBoolean(true)
        val rpc = object : InterfaceRPC {
            override val methods = setOf("storage.getString")
            override fun invoke(method: String, arguments: Any?) =
                CompletableFuture.completedFuture("""{"ok":true,"value":"saved"}""")
        }
        val source = """async function ${'$'}main(){let n=0;const name=await ${'$'}storage.getString("key");const draw=()=>${'$'}render(${'$'}element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("code", source)
        NativeInterfaceExecutor(scripts, { current.get() }, rpc).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            val frame = JSONObject(started.frame!!)
            val event = JSONObject().put("revision", frame.getLong("revision")).put("kind", "onClick")
                .put("id", frame.getJSONObject("tree").getJSONObject("events").getString("onClick"))
            val action = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertTrue(action.error, action.accepted)
            assertEquals("1", JSONObject(action.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            assertTrue(executor.pause().get(8, TimeUnit.SECONDS).accepted)
            assertTrue(executor.resume().get(8, TimeUnit.SECONDS).accepted)
            val after = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertEquals("2", JSONObject(after.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            current.set(false)
            assertFalse(executor.dispatch(event).get(8, TimeUnit.SECONDS).accepted)
        }
    }
}
}main(){let blocked=0;for(const f of [()=>${'
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val current = AtomicBoolean(true)
        val rpc = object : InterfaceRPC {
            override val methods = setOf("storage.getString")
            override fun invoke(method: String, arguments: Any?) =
                CompletableFuture.completedFuture("""{"ok":true,"value":"saved"}""")
        }
        val source = """async function ${'$'}main(){let n=0;const name=await ${'$'}storage.getString("key");const draw=()=>${'$'}render(${'$'}element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("code", source)
        NativeInterfaceExecutor(scripts, { current.get() }, rpc).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            val frame = JSONObject(started.frame!!)
            val event = JSONObject().put("revision", frame.getLong("revision")).put("kind", "onClick")
                .put("id", frame.getJSONObject("tree").getJSONObject("events").getString("onClick"))
            val action = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertTrue(action.error, action.accepted)
            assertEquals("1", JSONObject(action.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            assertTrue(executor.pause().get(8, TimeUnit.SECONDS).accepted)
            assertTrue(executor.resume().get(8, TimeUnit.SECONDS).accepted)
            val after = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertEquals("2", JSONObject(after.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            current.set(false)
            assertFalse(executor.dispatch(event).get(8, TimeUnit.SECONDS).accepted)
        }
    }
}
}storage.setString("x","y"),()=>${'
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val current = AtomicBoolean(true)
        val rpc = object : InterfaceRPC {
            override val methods = setOf("storage.getString")
            override fun invoke(method: String, arguments: Any?) =
                CompletableFuture.completedFuture("""{"ok":true,"value":"saved"}""")
        }
        val source = """async function ${'$'}main(){let n=0;const name=await ${'$'}storage.getString("key");const draw=()=>${'$'}render(${'$'}element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("code", source)
        NativeInterfaceExecutor(scripts, { current.get() }, rpc).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            val frame = JSONObject(started.frame!!)
            val event = JSONObject().put("revision", frame.getLong("revision")).put("kind", "onClick")
                .put("id", frame.getJSONObject("tree").getJSONObject("events").getString("onClick"))
            val action = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertTrue(action.error, action.accepted)
            assertEquals("1", JSONObject(action.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            assertTrue(executor.pause().get(8, TimeUnit.SECONDS).accepted)
            assertTrue(executor.resume().get(8, TimeUnit.SECONDS).accepted)
            val after = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertEquals("2", JSONObject(after.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            current.set(false)
            assertFalse(executor.dispatch(event).get(8, TimeUnit.SECONDS).accepted)
        }
    }
}
}calendar.delete({id:"x"}),()=>fetch("https://example.com")]){try{await f()}catch(e){blocked++}};${'
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val current = AtomicBoolean(true)
        val rpc = object : InterfaceRPC {
            override val methods = setOf("storage.getString")
            override fun invoke(method: String, arguments: Any?) =
                CompletableFuture.completedFuture("""{"ok":true,"value":"saved"}""")
        }
        val source = """async function ${'$'}main(){let n=0;const name=await ${'$'}storage.getString("key");const draw=()=>${'$'}render(${'$'}element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("code", source)
        NativeInterfaceExecutor(scripts, { current.get() }, rpc).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            val frame = JSONObject(started.frame!!)
            val event = JSONObject().put("revision", frame.getLong("revision")).put("kind", "onClick")
                .put("id", frame.getJSONObject("tree").getJSONObject("events").getString("onClick"))
            val action = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertTrue(action.error, action.accepted)
            assertEquals("1", JSONObject(action.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            assertTrue(executor.pause().get(8, TimeUnit.SECONDS).accepted)
            assertTrue(executor.resume().get(8, TimeUnit.SECONDS).accepted)
            val after = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertEquals("2", JSONObject(after.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            current.set(false)
            assertFalse(executor.dispatch(event).get(8, TimeUnit.SECONDS).accepted)
        }
    }
}
}render(String(blocked))}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("manifest", JSONObject().put("permissions", org.json.JSONArray(listOf("network", "calendarWrite")))).put("code", source)
        NativeInterfaceExecutor(scripts, { true }, com.everettjf.scriptwidget.core.runtime.IsolatedInterfaceRPC).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            assertEquals("2", JSONObject(started.frame!!).getString("tree"))
        }
    }

    @Test fun persistentQuickJsStateAndOwnerRevocation() {
        val scripts = SharedScripts(InstrumentationRegistry.getInstrumentation().targetContext)
        val current = AtomicBoolean(true)
        val rpc = object : InterfaceRPC {
            override val methods = setOf("storage.getString")
            override fun invoke(method: String, arguments: Any?) =
                CompletableFuture.completedFuture("""{"ok":true,"value":"saved"}""")
        }
        val source = """async function ${'$'}main(){let n=0;const name=await ${'$'}storage.getString("key");const draw=()=>${'$'}render(${'$'}element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}"""
        val prepared = JSONObject().put("ok", true).put("interface", JSONObject().put("entry", "app.jsx"))
            .put("code", source)
        NativeInterfaceExecutor(scripts, { current.get() }, rpc).use { executor ->
            val started = executor.start(prepared).get(8, TimeUnit.SECONDS)
            assertTrue(started.error, started.accepted)
            val frame = JSONObject(started.frame!!)
            val event = JSONObject().put("revision", frame.getLong("revision")).put("kind", "onClick")
                .put("id", frame.getJSONObject("tree").getJSONObject("events").getString("onClick"))
            val action = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertTrue(action.error, action.accepted)
            assertEquals("1", JSONObject(action.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            assertTrue(executor.pause().get(8, TimeUnit.SECONDS).accepted)
            assertTrue(executor.resume().get(8, TimeUnit.SECONDS).accepted)
            val after = executor.dispatch(event).get(8, TimeUnit.SECONDS)
            assertEquals("2", JSONObject(after.frame!!).getJSONObject("tree").getJSONArray("children").getString(1))
            current.set(false)
            assertFalse(executor.dispatch(event).get(8, TimeUnit.SECONDS).accepted)
        }
    }
}
