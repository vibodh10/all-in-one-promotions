import axios from "axios";
import { embeddedFetch } from "./embedded.js";

const api = axios.create({
    baseURL: "/api",
    withCredentials: true,
});

api.interceptors.request.use(async (config) => {
    config.adapter = async (axiosConfig) => {
        const url = `${axiosConfig.baseURL || ""}${axiosConfig.url}`;

        const response = await embeddedFetch(url, {
            method: axiosConfig.method?.toUpperCase(),
            headers: axiosConfig.headers?.toJSON?.() || axiosConfig.headers,
            body: axiosConfig.data,
        });

        const data = await response.json();

        if (!response.ok) {
            const error = new Error("Request failed");
            error.response = { status: response.status, data };
            throw error;
        }
        return {
            data,
            status: response.status,
            statusText: response.statusText,
            headers: Object.fromEntries(response.headers.entries()),
            config: axiosConfig,
            request: response,
        };
    };

    return config;
});

export default api;
