FROM nginx:1.26-alpine

COPY packages/frontend/dist /usr/share/nginx/html
COPY packages/whatsapp-plugin/dist /usr/share/nginx/html/whatsapp-plugin
COPY build/docker/gateway/nginx.conf /etc/nginx/conf.d/default.conf
# 许可证声明：前端产物同样是分发内容，放在资产目录下随镜像发布。
COPY LICENSE NOTICE /usr/share/nginx/html/

EXPOSE 8080
