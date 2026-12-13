/**
 * 异步动效特征包入口（供 `<LazyMotion features={...}>` 动态加载），
 * 保持 `domMax` 脱离首屏同步 shell / route-shell 闭包。
 */
export { domMax as default } from "motion/react";
