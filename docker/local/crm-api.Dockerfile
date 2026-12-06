FROM eclipse-temurin:21-jre-alpine

WORKDIR /app
RUN addgroup -S crm && adduser -S -h /app -G crm crm \
    && mkdir /app/uploads && chown crm:crm /app/uploads
COPY --chown=crm:crm app.jar /app/app.jar

USER crm
EXPOSE 19742
ENTRYPOINT ["java", "-Xms48m", "-Xmx384m", "-XX:ActiveProcessorCount=2", "-jar", "/app/app.jar"]
