package test.hep;

import io.swagger.annotations.*;
import java.util.*;
import javax.servlet.*;
import javax.servlet.http.*;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;
import springfox.documentation.builders.*;
import springfox.documentation.service.ApiKey;
import springfox.documentation.service.AuthorizationScope;
import springfox.documentation.service.SecurityReference;
import springfox.documentation.spi.DocumentationType;
import springfox.documentation.spi.service.contexts.SecurityContext;
import springfox.documentation.spring.web.plugins.Docket;
import springfox.documentation.swagger2.annotations.EnableSwagger2;

/** 真正运行指定版本的 Springfox；Swagger 文件由扫描生成，不手写。 */
@SpringBootApplication
@EnableSwagger2
public class Application {
  public static void main(String[] args) { SpringApplication.run(Application.class, args); }

  @Bean public Docket documentation() {
    return new Docket(DocumentationType.SWAGGER_2)
      .select().apis(RequestHandlerSelectors.basePackage("test.hep")).paths(PathSelectors.any()).build()
      .apiInfo(new ApiInfoBuilder().title("Springfox 2.9.2 HTTPS acceptance").version("1.0").build())
      .securitySchemes(Collections.singletonList(new ApiKey("fixtureKey", "X-API-Key", "header")))
      .securityContexts(Collections.singletonList(SecurityContext.builder().securityReferences(Collections.singletonList(
        new SecurityReference("fixtureKey", new AuthorizationScope[0]))).forPaths(PathSelectors.any()).build()));
  }

  @Bean public FilterRegistrationBean<Filter> fixtureAuthentication() {
    FilterRegistrationBean<Filter> registration = new FilterRegistrationBean<>();
    registration.setFilter(new Filter() {
      public void init(FilterConfig config) {}
      public void destroy() {}
      public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain) throws java.io.IOException, ServletException {
        if (!"springfox-test-key".equals(((HttpServletRequest) request).getHeader("X-API-Key"))) {
          HttpServletResponse http = (HttpServletResponse) response;
          http.setStatus(401); http.setContentType("application/json"); http.getWriter().write("{\"error\":\"X-API-Key missing or invalid\"}");
          return;
        }
        chain.doFilter(request, response);
      }
    });
    return registration;
  }

  @Api(tags = "items")
  @RestController
  @RequestMapping(value = "/items", produces = MediaType.APPLICATION_JSON_VALUE)
  public static class Items {
    @ApiOperation(value = "不支持的表单", nickname = "springfox_form")
    @PostMapping(value = "/form", consumes = MediaType.APPLICATION_FORM_URLENCODED_VALUE)
    public void form(@RequestParam("title") String title) {
      throw new IllegalStateException("Skipped form operation must not be called");
    }

    @ApiOperation(value = "不支持的上传", nickname = "springfox_upload")
    @PostMapping(value = "/upload", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public void upload(@RequestParam("file") MultipartFile file) {
      throw new IllegalStateException("Skipped upload operation must not be called");
    }

    @ApiOperation(value = "读取条目", nickname = "springfox_get")
    @GetMapping("/{id}")
    public Map<String, Object> get(@ApiParam(required = true) @PathVariable("id") Long id,
        @ApiParam(allowableValues = "open,closed") @RequestParam(value = "state", defaultValue = "open") String state,
        @ApiParam @RequestParam(value = "labels", required = false) List<String> labels) {
      Map<String, Object> result = new LinkedHashMap<>();
      result.put("id", id); result.put("state", state); result.put("labels", labels); return result;
    }

    @ApiOperation(value = "创建条目", nickname = "springfox_create")
    @ApiResponses(@ApiResponse(code = 201, message = "created", response = ItemInput.class))
    @PostMapping(consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<ItemInput> create(@ApiParam(required = true) @RequestBody ItemInput input) {
      return ResponseEntity.status(201).body(input);
    }
  }

  @ApiModel(description = "嵌套引用、枚举和数组的真实 Springfox 模型")
  public static class ItemInput {
    @ApiModelProperty(required = true, example = "中文 & test") public String name;
    @ApiModelProperty(required = true, allowableValues = "range[1, 10]") public Integer count;
    public Detail detail;
    public List<String> labels;
  }
  public static class Detail { public String owner; public Boolean active; }
}
