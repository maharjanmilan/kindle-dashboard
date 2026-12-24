import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "kindle-dashboard",
		compatibilityDate: "2024-09-23",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "worker.js",
		env: {
			HA_BASE_URL: bindings.text("https://ha.4456.de"),
			HA_ROOM_ENTITY_ID: bindings.text("sensor.echo_dot_temperature"),
			HA_WEATHER_ENTITY_ID: bindings.text("weather.forecast_home"),
			HA_BS_DAY_ENTITY_ID: bindings.text("sensor.bs_day"),
			HA_BS_MONTH_ENTITY_ID: bindings.text("sensor.bs_month"),
			HA_BS_YEAR_ENTITY_ID: bindings.text("sensor.bs_year"),
			HA_TRANSIT_ENTITY_PREFIX: bindings.text("sensor.home_spandau_bahnhof_verbindung_"),
			HA_POWER_ENTITY_ID: bindings.text("sensor.plug_current_consumption"),
			DASHBOARD_BUCKET: bindings.r2({
				name: "kindle-dashboard",
			}),
			MYBROWSER: bindings.browser({}),
			// EUR->NPR best rate from the "remit" worker's /best route.
			// REMIT_URL is only the fallback for local dev.
			REMIT_URL: bindings.text("https://remit.maharjan.workers.dev"),
			REMIT: bindings.worker({
				worker: "remit",
			}),
		},
	},
});
