FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
RUN mvn -q -B dependency:go-offline
COPY src ./src
RUN mvn -q -B package -DskipTests

FROM eclipse-temurin:21-jre
COPY --from=build /src/target/vessel-density-1.0.0.jar /app/vessel-density.jar
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-jar", "/app/vessel-density.jar"]
